import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  expandMatrix,
  gradingOf,
  gradingsOf,
  likeForLike,
  renderExperimentReport,
  renderRegradings,
  summarizeRegradings,
  verdictOf,
  type CellResult,
  type EvalTaskResult,
  type ExperimentCell,
  type Grading,
} from "@flare-bench/core";
import {
  cellPaths,
  collectCellResults,
  gradeCell,
  graderOf,
  hashSource,
  planRegrade,
  referenceFingerprint,
  regradeCell,
  runCell,
  stageCell,
  type CellRunOptions,
} from "@flare-bench/eval-harness";

const tmpRoot = mkdtempSync(join(tmpdir(), "flare-bench-regrade-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const TASK = "edge-rate-ledger";

function cells(harness: "handoff" | "reference" = "handoff", trials = 1): ExperimentCell[] {
  return expandMatrix({
    id: "m1",
    tasks: [TASK],
    harnesses: [harness],
    models: ["sonnet"],
    skills: ["none"],
    trials,
    budget: { maxWallMs: 20_000 },
  }).cells;
}

/** What a grader returns: passing, or failing the required checks named. */
function evalResult(failed: string[] = [], monthlyUsd?: number): EvalTaskResult {
  return {
    id: "x",
    runId: "x",
    taskId: TASK,
    status: failed.length ? "partial" : "passed",
    score: { total: failed.length ? 60 : 95, correctness: 90, speed: 90, resourceEfficiency: 90, architecture: 90, grade: "A", gatedByCorrectness: false },
    resources: { estimatedCostPer1MOpsUsd: 2 },
    checks: [
      { id: "func-a", name: "a", category: "functional", passed: !failed.includes("func-a") },
      { id: "func-b", name: "b", category: "functional", passed: !failed.includes("func-b") },
      // Neither decides a pass, so neither is part of a verdict.
      { id: "arch-x", name: "x", category: "architecture", passed: false },
      { id: "adv-y", name: "y", category: "functional", passed: false, advisory: true },
    ],
    evalDurationMs: 120_000,
    ...(monthlyUsd === undefined ? {} : { efficiency: { monthlyUsd, notes: [] } }),
  } as unknown as EvalTaskResult;
}

/** Options whose grader returns the next of `outcomes` each time it is asked. */
function options(name: string, outcomes: EvalTaskResult[] = [evalResult()]): CellRunOptions {
  let n = 0;
  return {
    workRoot: mkdtempSync(join(tmpRoot, `${name}-`)),
    skillsOptions: { cacheDir: join(tmpRoot, "cache") },
    installDeps: (dir) => {
      mkdirSync(join(dir, "node_modules", "cf", "bin"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "cf", "bin", "cf"), "#!/usr/bin/env node\n");
    },
    evaluate: async () => outcomes[Math.min(n++, outcomes.length - 1)],
  };
}

const AGENT = {
  exit: "completed" as const,
  wallMs: 600_000,
  turns: 12,
  toolCalls: 3,
  toolCallsByName: {},
  tokens: null,
  costUsd: null,
  costSource: "none" as const,
  skillsInvoked: [],
  summary: "Built it.",
};

describe("a grading says what graded what", () => {
  it("records the task's grader and a hash of the source it graded", async () => {
    const opts = options("first");
    const staged = stageCell(cells()[0], opts);
    const result = await gradeCell(staged, { agent: AGENT }, opts);
    expect(result.grader).toBe(referenceFingerprint(TASK));
    expect(result.grader).toMatch(/^[0-9a-f]{16}$/);
    expect(result.source).toMatch(/^[0-9a-f]{16}$/);
    expect(result).not.toHaveProperty("earlier");
    expect(existsSync(staged.paths.gradingsDir)).toBe(false);
  });

  it("hashes a tree by path and content", () => {
    const make = (name: string, files: Record<string, string>) => {
      const dir = join(tmpRoot, name);
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      return hashSource(dir);
    };
    const base = { "package.json": "{}", "src/index.ts": "export default {};\n", "src/do/account.ts": "export class Account {}\n" };
    const same = make("hash-a", base);
    expect(make("hash-b", base)).toBe(same);
    expect(make("hash-c", { ...base, "src/index.ts": "export default { fetch() {} };\n" })).not.toBe(same);
    expect(make("hash-d", { ...base, "src/added.ts": "" })).not.toBe(same);
    // The same bytes under another name are another source.
    const { "src/do/account.ts": moved, ...rest } = base;
    expect(make("hash-e", { ...rest, "src/account.ts": moved })).not.toBe(same);
  });

  it("does not count what a session leaves beside its source", async () => {
    const opts = options("beside");
    const staged = stageCell(cells()[0], opts);
    const first = await gradeCell(staged, { agent: AGENT }, opts);
    // Build output, local state and installed packages are not graded, so they are not hashed.
    mkdirSync(join(staged.paths.workspace, ".cloudflare", "state"), { recursive: true });
    writeFileSync(join(staged.paths.workspace, ".cloudflare", "state", "db.sqlite"), "state");
    mkdirSync(join(staged.paths.workspace, "dist"));
    writeFileSync(join(staged.paths.workspace, "dist", "index.js"), "built");
    writeFileSync(join(staged.paths.workspace, "node_modules", "added.js"), "installed");
    expect((await regradeCell(staged.paths.root, opts)).source).toBe(first.source);
  });

  it("has no grader to name for a task it does not know", () => {
    expect(graderOf("no-such-task")).toBeUndefined();
    expect(graderOf(TASK)).toBe(referenceFingerprint(TASK));
  });
});

describe("grading a cell again", () => {
  it("keeps the earlier result whole and what it found in the new one", async () => {
    const opts = options("again", [evalResult([], 50), evalResult(["func-b"], 51), evalResult([], 50.5)]);
    const staged = stageCell(cells()[0], opts);
    const first = await gradeCell(staged, { agent: AGENT, sessionStartedAt: "2026-01-01T00:00:00.000Z" }, opts);
    const firstFile = readFileSync(staged.paths.resultFile, "utf8");

    const second = await regradeCell(staged.paths.root, opts);
    expect(second.result.status).toBe("partial");
    expect(second.earlier).toEqual([gradingOf(first)]);
    expect(second.earlier![0]).toMatchObject({ status: "passed", failed: [], monthlyUsd: 50, grader: first.grader, source: first.source });
    // What the session did is the session's, not the grading's.
    expect(second.agent).toEqual(first.agent);
    expect(second.startedAt).toBe(first.startedAt);
    expect(second.valid).toBe(true);
    expect(readFileSync(join(staged.paths.gradingsDir, "1.json"), "utf8")).toBe(firstFile);
    expect(JSON.parse(readFileSync(staged.paths.resultFile, "utf8"))).toEqual(second);

    const third = await regradeCell(staged.paths.root, opts);
    expect(third.earlier).toEqual([gradingOf(first), gradingOf(second)]);
    expect(readdirSync(staged.paths.gradingsDir).sort()).toEqual(["1.json", "2.json"]);
    expect(JSON.parse(readFileSync(join(staged.paths.gradingsDir, "2.json"), "utf8"))).toEqual(second);
    expect(gradingsOf(third).map(verdictOf)).toEqual(["passed", "partial, failing func-b", "passed"]);
    // One result per cell, as before: the latest.
    expect(collectCellResults(opts.workRoot)).toEqual([third]);
  });

  it("keeps a cell out of the count that was out of it before", async () => {
    const opts = options("invalid");
    const staged = stageCell(cells()[0], opts);
    await gradeCell(staged, { agent: AGENT, valid: false, invalidReasons: ["skills leaked"] }, opts);
    const again = await regradeCell(staged.paths.root, opts);
    expect(again.valid).toBe(false);
    expect(again.invalidReasons).toEqual(["skills leaked"]);
  });

  it("sees a workspace that was changed between gradings", async () => {
    const opts = options("changed");
    const staged = stageCell(cells()[0], opts);
    const first = await gradeCell(staged, { agent: AGENT }, opts);
    writeFileSync(join(staged.paths.workspace, "src", "index.ts"), "export default {};\n");
    const second = await regradeCell(staged.paths.root, opts);
    expect(second.source).not.toBe(first.source);
    const [summary] = summarizeRegradings([second]);
    expect(summary.sourceChanged).toBe(true);
    expect(renderRegradings([second]).join("\n")).toContain("the workspace was changed after the session");
  });

  it("has nothing to do for a cell that was never graded, or never staged", async () => {
    const opts = options("never");
    const staged = stageCell(cells()[0], opts);
    await expect(regradeCell(staged.paths.root, opts)).rejects.toThrow(/nothing to grade again/);
    const ref = options("ref");
    const [cell] = cells("reference");
    await runCell(cell, ref);
    await expect(regradeCell(cellPaths(ref.workRoot, cell.id).root, ref)).rejects.toThrow(/not a staged cell/);
  });
});

describe("choosing what to grade again", () => {
  async function graded(name: string) {
    const opts = options(name, [evalResult(), evalResult(["func-a"]), evalResult()]);
    const staged = cells("handoff", 3).map((c) => stageCell(c, opts));
    for (const s of staged) await gradeCell(s, { agent: AGENT }, opts);
    // The first cell was graded by a grader that has since changed, the second before graders were recorded.
    const rewrite = (i: number, change: (r: CellResult) => void) => {
      const r = JSON.parse(readFileSync(staged[i].paths.resultFile, "utf8")) as CellResult;
      change(r);
      writeFileSync(staged[i].paths.resultFile, JSON.stringify(r));
    };
    rewrite(0, (r) => (r.grader = "0000000000000000"));
    rewrite(1, (r) => delete r.grader);
    return { opts, ids: staged.map((s) => s.cell.id) };
  }

  it("picks the cells the current grader has not graded, unless told to take all", async () => {
    const { opts, ids } = await graded("pick");
    const stale = planRegrade(opts.workRoot);
    expect(stale.map((c) => c.result.cell.id)).toEqual([ids[0], ids[1]].sort());
    expect(stale.every((c) => c.grader === referenceFingerprint(TASK) && c.byCurrent === 0)).toBe(true);
    expect(stale[0].lastGradeMs).toBe(120_000);
    const all = planRegrade(opts.workRoot, { which: "all" });
    expect(all.map((c) => c.result.cell.id)).toEqual([...ids].sort());
    expect(all.find((c) => c.result.cell.id === ids[2])!.byCurrent).toBe(1);
  });

  it("narrows by verdict, by name and by how often the current grader has graded", async () => {
    const { opts, ids } = await graded("narrow");
    expect(planRegrade(opts.workRoot, { which: "all", only: "not-passed" }).map((c) => c.result.cell.id)).toEqual([ids[1]]);
    expect(planRegrade(opts.workRoot, { which: "all", only: "passed" }).map((c) => c.result.cell.id)).toEqual([ids[0], ids[2]].sort());
    const trial = ids[2].slice(ids[2].lastIndexOf("~"));
    expect(planRegrade(opts.workRoot, { which: "all", matching: [trial, "nothing-like-this"] }).map((c) => c.result.cell.id)).toEqual([ids[2]]);
    // Twice each under the current grader: the third cell has one, the others none.
    expect(planRegrade(opts.workRoot, { which: "all", until: 1 }).map((c) => c.result.cell.id)).toEqual([ids[0], ids[1]].sort());
    expect(planRegrade(opts.workRoot, { which: "all", until: 2 })).toHaveLength(3);
  });

  it("is done when every cell has been graded by the current grader", async () => {
    const { opts } = await graded("done");
    for (const c of planRegrade(opts.workRoot)) await regradeCell(c.cellDir, opts);
    expect(planRegrade(opts.workRoot)).toEqual([]);
    expect(planRegrade(join(opts.workRoot, "missing"))).toEqual([]);
  });

  it("passes over results with no staged workspace behind them", async () => {
    const opts = options("mixed");
    await runCell(cells("reference")[0], opts);
    const staged = stageCell(cells()[0], opts);
    await gradeCell(staged, { agent: AGENT }, opts);
    expect(planRegrade(opts.workRoot, { which: "all" }).map((c) => c.cellDir)).toEqual([staged.paths.root]);
  });
});

describe("what gradings of one cell say together", () => {
  const cell = cells()[0];
  const grading = (over: Partial<Grading>): Grading => ({
    gradedAt: "2026-12-10T23:09:56.000Z",
    grader: "aaaaaaaaaaaaaaaa",
    source: "ssssssssssssssss",
    status: "passed",
    score: 95,
    failed: [],
    monthlyUsd: 56.8,
    ...over,
  });
  /** A cell whose gradings were these, oldest first. */
  const result = (id: string, gradings: Grading[]): CellResult => {
    const last = gradings[gradings.length - 1];
    return {
      cell: { ...cell, id },
      result: {
        ...evalResult(last.failed, last.monthlyUsd),
        status: last.status,
      },
      agent: null,
      startedAt: "2026-12-10T22:00:00.000Z",
      finishedAt: last.gradedAt,
      valid: true,
      ...(last.grader ? { grader: last.grader } : {}),
      ...(last.source ? { source: last.source } : {}),
      ...(gradings.length > 1 ? { earlier: gradings.slice(0, -1) } : {}),
    } as CellResult;
  };
  const late: Partial<Grading> = { status: "partial", failed: ["func-b"], score: 60 };

  it("takes a verdict to be the status and the required checks failed", () => {
    const r = result("c", [grading(late)]);
    expect(gradingOf(r).failed).toEqual(["func-b"]);
    expect(verdictOf(gradingOf(r))).toBe("partial, failing func-b");
    expect(verdictOf(grading({}))).toBe("passed");
    expect(gradingsOf(r)).toHaveLength(1);
    expect(summarizeRegradings([r])).toEqual([]);
    expect(renderRegradings([r])).toEqual([]);
  });

  it("calls two gradings like for like only when both say what graded what", () => {
    expect(likeForLike(grading({}), grading({}))).toBe(true);
    expect(likeForLike(grading({}), grading({ grader: "bbbbbbbbbbbbbbbb" }))).toBe(false);
    expect(likeForLike(grading({}), grading({ source: "tttttttttttttttt" }))).toBe(false);
    expect(likeForLike(grading({ grader: undefined }), grading({ grader: undefined }))).toBe(false);
    expect(likeForLike(grading({ source: undefined }), grading({ source: undefined }))).toBe(false);
  });

  it("tells a verdict that held from one that moved with the grader and one that is not settled", () => {
    const held = result("a-held", [grading({ monthlyUsd: 56.0 }), grading({ monthlyUsd: 57.0 }), grading({ monthlyUsd: 56.5 })]);
    const moved = result("b-moved", [grading({ grader: "bbbbbbbbbbbbbbbb" }), grading(late)]);
    const unrecorded = result("c-unrecorded", [grading({ grader: undefined, source: undefined }), grading(late)]);
    const unsettled = result("d-unsettled", [
      grading({ gradedAt: "2026-12-11T00:47:53.000Z" }),
      grading({ ...late, gradedAt: "2026-12-11T02:34:18.000Z" }),
      grading({ gradedAt: "2026-12-11T03:45:53.000Z" }),
    ]);
    const once = result("e-once", [grading({})]);
    const all = [unsettled, once, moved, held, unrecorded];
    const summary = summarizeRegradings(all);
    expect(summary.map((s) => [s.cellId, s.outcome])).toEqual([
      ["a-held", "held"],
      ["b-moved", "moved"],
      ["c-unrecorded", "moved"],
      ["d-unsettled", "unsettled"],
    ]);
    // (57.0 - 56.0) / 56.5
    expect(summary[0].billSpread).toBeCloseTo(1 / 56.5, 6);
    // The earlier grading was by another grader: its bill is not compared with this one's.
    expect(summary[1].billSpread).toBeNull();
    expect(summary.every((s) => !s.sourceChanged)).toBe(true);

    const text = renderRegradings(all).join("\n");
    expect(text).toContain("4 of 5 cells were graded more than once, 10 gradings in all.");
    expect(text).toContain("- 1 cell got the same verdict every time.");
    expect(text).toContain("- 2 cells got a different verdict, and never from two gradings of the same source by the same grader");
    expect(text).toContain("- 1 cell got different verdicts from the same grader on the same source.");
    expect(text).toContain("a cell's bill differed by at most 1.8% of its median, over 2 cells.");
    // The ones that did not hold are shown grading by grading; the one that held is only counted.
    expect(text).toContain("| `d-unsettled` (not settled) | 2026-12-11 00:47 | `aaaaaaaa` | `ssssssss` | passed | $56.80 |");
    expect(text).toContain("|  | 2026-12-11 02:34 | `aaaaaaaa` | `ssssssss` | partial, failing func-b | $56.80 |");
    expect(text).toContain("| `c-unrecorded` | 2026-12-10 23:09 | not recorded | not recorded | passed | $56.80 |");
    expect(text).not.toContain("`a-held`");
    expect(text).not.toContain("the workspace was changed");
  });

  it("says when the grader that could not settle a cell is not the one whose verdict stands", () => {
    // One grader said pass, fail, pass. It was changed, and the grader that replaced it has said the same thing twice.
    const pinned = { ...late, grader: "bbbbbbbbbbbbbbbb" };
    const since = result("a-since", [grading({}), grading(late), grading({}), grading(pinned), grading(pinned)]);
    // The same, with the new grader having graded it once: nothing yet says that it repeats.
    const notYet = result("b-not-yet", [grading({}), grading(late), grading(pinned)]);
    // And one the grader that stands disagrees with itself about.
    const still = result("c-still", [grading({}), grading({}), grading(pinned), grading({ grader: "bbbbbbbbbbbbbbbb" })]);
    const summary = summarizeRegradings([since, notYet, still]);
    expect(summary.map((s) => [s.cellId, s.outcome, s.settledSince])).toEqual([
      ["a-since", "unsettled", true],
      ["b-not-yet", "unsettled", false],
      ["c-still", "unsettled", false],
    ]);
    const text = renderRegradings([since, notYet, still]).join("\n");
    expect(text).toContain("- 2 cells got different verdicts from the same grader on the same source.");
    expect(text).toContain("- 1 cell got different verdicts from an earlier grader on the same source, and the same verdict each time from the grader that graded it last.");
    expect(text).toContain("| `a-since` (not settled by an earlier grader) |");
    expect(text).toContain("| `b-not-yet` (not settled) |");
    // A cell that held or only moved is never one of these.
    expect(summarizeRegradings([result("d", [grading({}), grading(pinned), grading(pinned)])])[0]).toMatchObject({ outcome: "moved", settledSince: false });
  });

  it("is a section of the report when some cell was graded again and none when no cell was", () => {
    const once = result("e-once", [grading({})]);
    expect(renderExperimentReport([once])).not.toContain("Graded more than once");
    const twice = result("a-held", [grading({}), grading({})]);
    const report = renderExperimentReport([once, twice]);
    expect(report).toContain("### Graded more than once");
    expect(report).toContain("1 of 2 cells were graded more than once, 2 gradings in all.");
    expect(report).not.toContain("| Cell | Graded |");
  });
});
