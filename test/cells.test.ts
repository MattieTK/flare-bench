import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  expandMatrix,
  renderExperimentReport,
  renderSessionSummaries,
  scoredCells,
  summarizeVariants,
  telemetryFromHandoff,
  type CellResult,
  type EvalTaskResult,
  type ExperimentCell,
  type HarnessId,
} from "@flare-bench/core";
import {
  cellPaths,
  collectCellResults,
  gradeCell,
  gradeHandoffCell,
  loadStagedCell,
  reservePorts,
  renderSkillsIndex,
  resolveSkillBundle,
  runCell,
  runMatrix,
  SKILL_BUNDLES,
  SKILLS_REF_MARKER,
  stageCell,
  type CellRunOptions,
  type EvaluateTaskOptions,
} from "@flare-bench/eval-harness";

const FIXTURES = resolve(import.meta.dirname, "fixtures");
const FAKE_BIN = join(FIXTURES, "bin", "fake-harness.mjs");
const tmpRoot = mkdtempSync(join(tmpdir(), "flare-bench-cells-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

function fakeBundleDir(): string {
  const dir = mkdtempSync(join(tmpRoot, "skills-"));
  mkdirSync(join(dir, "skills", "cf-cli"), { recursive: true });
  writeFileSync(
    join(dir, "skills", "cf-cli", "SKILL.md"),
    "---\nname: cf-cli\ndescription: >-\n  Use the cf CLI to build,\n  preview and deploy.\n---\n# cf\n",
  );
  mkdirSync(join(dir, "skills", "durable-objects"), { recursive: true });
  writeFileSync(
    join(dir, "skills", "durable-objects", "SKILL.md"),
    '---\nname: durable-objects\ndescription: "Stateful coordination with Durable Objects."\n---\n# DO\n',
  );
  writeFileSync(join(dir, SKILLS_REF_MARKER), `${SKILL_BUNDLES["cloudflare-skills"].ref}\n`);
  return dir;
}

function cells(harnesses: HarnessId[], skills = ["none"], trials = 1): ExperimentCell[] {
  return expandMatrix({
    id: "m1",
    tasks: ["edge-rate-ledger"],
    harnesses,
    models: ["sonnet"],
    skills,
    trials,
    budget: { maxWallMs: 20_000 },
  }).cells;
}

function fakeEvalResult(taskId: string, status: EvalTaskResult["status"] = "passed"): EvalTaskResult {
  return {
    id: "x",
    runId: "x",
    taskId,
    status,
    score: {
      total: status === "passed" ? 90 : 20,
      correctness: 90,
      speed: 90,
      resourceEfficiency: 90,
      architecture: 90,
      grade: "A",
      gatedByCorrectness: false,
    },
    resources: { estimatedCostPer1MOpsUsd: 2 },
    checks: [],
  } as unknown as EvalTaskResult;
}

/** Options with the real grader and dependency install replaced by recorders. */
function options(name: string, over: Partial<CellRunOptions> = {}) {
  const calls: Array<{ taskId: string; opts: EvaluateTaskOptions; files: string[] }> = [];
  const opts: CellRunOptions = {
    workRoot: mkdtempSync(join(tmpRoot, `${name}-`)),
    skillsOptions: {
      cacheDir: join(tmpRoot, "cache"),
      localDirs: { "cloudflare-skills": fakeBundleDir() },
    },
    installDeps: (dir) => {
      // The shape the recorder wrapper looks for.
      mkdirSync(join(dir, "node_modules", "cf", "bin"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "cf", "bin", "cf"), "#!/usr/bin/env node\n");
    },
    evaluate: async (taskId, o) => {
      const dir = o.agent.workspaceOverrideDir;
      calls.push({ taskId, opts: o, files: dir ? readdirSync(dir).sort() : [] });
      return fakeEvalResult(taskId);
    },
    graceMs: 200,
    ...over,
  };
  return { opts, calls };
}

describe("reserved ports", () => {
  it("gives each cell under a work root its own block and tells the agent", () => {
    const { opts } = options("ports");
    const staged = cells(["handoff"], ["none", "cloudflare"], 3).map((c) => stageCell(c, opts));
    const blocks = staged.map((s) => s.ports!);
    expect(new Set(blocks.map((b) => b.from)).size).toBe(staged.length);
    for (const [i, s] of staged.entries()) {
      const b = blocks[i];
      expect(b.to - b.from).toBe(9);
      expect(b.from).toBeGreaterThanOrEqual(20_000);
      expect(b.to).toBeLessThan(45_000);
      expect(s.brief).toContain(`Ports ${b.from} to ${b.to} are reserved for this session`);
      expect(loadStagedCell(s.paths.root).ports).toEqual(b);
    }
  });

  it("is stable for a cell and moves past a block another cell holds", () => {
    const root = mkdtempSync(join(tmpRoot, "reserve-"));
    const first = reservePorts(root, "cell-a");
    expect(reservePorts(root, "cell-a")).toEqual(first);
    // Another cell already holds the block cell-a would get.
    mkdirSync(join(root, "cell-b"));
    writeFileSync(join(root, "cell-b", "cell.json"), JSON.stringify({ ports: first }));
    const moved = reservePorts(root, "cell-a");
    expect(moved.from).toBe(first.from + 10 > 44_990 ? 20_000 : first.from + 10);
    expect(reservePorts(join(root, "missing"), "cell-a").from).toBeGreaterThanOrEqual(20_000);
  });
});

describe("staging a cell", () => {
  it("creates a workspace with private dependencies, a recorded cf and the brief", () => {
    const { opts } = options("stage");
    const [cell] = cells(["handoff"]);
    const staged = stageCell(cell, opts);
    const p = staged.paths;

    expect(existsSync(join(p.workspace, "cloudflare.config.ts"))).toBe(true);
    expect(existsSync(join(p.workspace, "src", "index.ts"))).toBe(true);
    expect(staged.cliRecorded).toBe(true);
    const wrapper = readFileSync(join(p.workspace, "node_modules", "cf", "bin", "cf"), "utf8");
    expect(wrapper).toContain(p.cliLog);
    expect(wrapper).toContain("FLARE_BENCH_CF_OFFLINE");

    expect(readFileSync(p.briefFile, "utf8")).toBe(staged.brief);
    expect(staged.brief).toContain("## Ground rules");
    expect(staged.brief).not.toContain("Available skills");
    expect(existsSync(p.skills)).toBe(false);

    const reloaded = loadStagedCell(p.root);
    expect(reloaded.cell).toEqual(cell);
    expect(reloaded.brief).toBe(staged.brief);
    expect(reloaded.paths).toEqual(p);
  });

  it("refuses to stage over an existing cell", () => {
    const { opts } = options("twice");
    const [cell] = cells(["handoff"]);
    stageCell(cell, opts);
    expect(() => stageCell(cell, opts)).toThrow(/already staged/);
  });

  it("hands skills to a harness without a skills mechanism as files plus an index", () => {
    const { opts } = options("skills");
    const cell = cells(["handoff"], ["cloudflare"])[0];
    const staged = stageCell(cell, opts);
    const skillFile = join(staged.paths.skills, "cloudflare-skills", "cf-cli", "SKILL.md");
    expect(existsSync(skillFile)).toBe(true);
    expect(staged.brief).toContain("## Available skills");
    // Folded YAML descriptions are joined; the path lets the agent read the body on demand.
    expect(staged.brief).toContain(
      `- cloudflare:cf-cli: Use the cf CLI to build, preview and deploy. (${skillFile})`,
    );
    expect(staged.brief).toContain("cloudflare:durable-objects: Stateful coordination");
    // The skills sit beside the workspace, not in it: they are not part of the solution.
    expect(existsSync(join(staged.paths.workspace, "skills"))).toBe(false);
    expect(staged.skillBundles).toEqual([
      { id: "cloudflare-skills", ref: SKILL_BUNDLES["cloudflare-skills"].ref, verified: true },
    ]);
  });

  it("leaves a native-skills harness's brief free of the index", () => {
    const { opts } = options("native");
    const cell = cells(["claude-code"], ["cloudflare"])[0];
    const staged = stageCell(cell, opts);
    expect(staged.brief).not.toContain("Available skills");
    expect(existsSync(staged.paths.skills)).toBe(false);
  });

  it("renders an index even when a skill has no frontmatter", () => {
    const dir = mkdtempSync(join(tmpRoot, "plain-"));
    mkdirSync(join(dir, "skills", "bare"), { recursive: true });
    writeFileSync(join(dir, "skills", "bare", "SKILL.md"), "# no frontmatter\n");
    writeFileSync(join(dir, SKILLS_REF_MARKER), "abc\n");
    const bundle = resolveSkillBundle("cloudflare-skills", {
      cacheDir: join(tmpRoot, "cache"),
      localDirs: { "cloudflare-skills": dir },
    });
    const text = renderSkillsIndex([{ bundle, dir: join(dir, "skills") }]);
    expect(text).toContain("- cloudflare:bare: ");
  });
});

describe("grading a cell", () => {
  it("grades a clean copy and leaves the workspace as the agent left it", async () => {
    const { opts, calls } = options("grade");
    const [cell] = cells(["handoff"]);
    const staged = stageCell(cell, opts);
    const ws = staged.paths.workspace;
    // What an agent session leaves behind besides source.
    mkdirSync(join(ws, ".cloudflare", "state"), { recursive: true });
    writeFileSync(join(ws, ".cloudflare", "state", "db.sqlite"), "stale");
    mkdirSync(join(ws, "dist"));
    writeFileSync(join(ws, "src", "added.ts"), "export {};\n");

    const result = await gradeCell(staged, { agent: null }, opts);

    expect(calls).toHaveLength(1);
    expect(calls[0].opts.agent.workspaceOverrideDir).toBe(staged.paths.gradeDir);
    expect(calls[0].files).toContain("src");
    expect(calls[0].files).not.toContain("node_modules");
    expect(calls[0].files).not.toContain(".cloudflare");
    expect(calls[0].files).not.toContain("dist");
    expect(calls[0].opts.session?.cliLogFile).toBe(staged.paths.cliLog);

    expect(existsSync(join(ws, ".cloudflare", "state", "db.sqlite"))).toBe(true);
    expect(existsSync(join(ws, "node_modules", "cf", "bin", "cf"))).toBe(true);
    expect(existsSync(staged.paths.gradeDir)).toBe(false);

    expect(result.valid).toBe(true);
    expect(result.result.id).toBe(`m1:${cell.id}`);
    expect(result.artifactsDir).toBe(staged.paths.root);
    expect(JSON.parse(readFileSync(staged.paths.resultFile, "utf8"))).toEqual(result);
  });

  it("removes the grading copy even when the grader throws", async () => {
    const { opts } = options("throw", {
      evaluate: async () => {
        throw new Error("grader exploded");
      },
    });
    const staged = stageCell(cells(["handoff"])[0], opts);
    await expect(gradeCell(staged, { agent: null }, opts)).rejects.toThrow("grader exploded");
    expect(existsSync(staged.paths.gradeDir)).toBe(false);
    expect(existsSync(staged.paths.resultFile)).toBe(false);
  });

  it("never grades two cells at once", async () => {
    let active = 0;
    let peak = 0;
    const { opts } = options("serial", {
      evaluate: async (taskId) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 25));
        active--;
        return fakeEvalResult(taskId);
      },
    });
    const staged = cells(["handoff"], ["none"], 3).map((c) => stageCell(c, opts));
    await Promise.all(staged.map((s) => gradeCell(s, { agent: null }, opts)));
    expect(peak).toBe(1);
  });
});

describe("handoff cells", () => {
  it("needs the driver's report before grading", async () => {
    const { opts } = options("noreport");
    const staged = stageCell(cells(["handoff"])[0], opts);
    await expect(gradeHandoffCell(staged.paths.root, opts)).rejects.toThrow(/handoff\.json is missing/);
  });

  it("grades with self-reported telemetry read from handoff.json", async () => {
    const { opts } = options("report");
    const staged = stageCell(cells(["handoff"])[0], opts);
    writeFileSync(
      staged.paths.handoffFile,
      JSON.stringify({ wallMs: 300_000, turns: 21, totalTokens: 500_000, driver: "subagent" }),
    );
    const result = await gradeHandoffCell(staged.paths.root, opts);
    expect(result.agent).toMatchObject({
      exit: "completed",
      wallMs: 300_000,
      turns: 21,
      tokens: null,
      costUsd: null,
      costSource: "none",
      source: "self-reported",
      reportedTotalTokens: 500_000,
      harnessVersion: "subagent",
    });
  });

  it("prices a report that splits tokens by class and trusts a stated cost over it", () => {
    const pricing = { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 };
    const tokens = { input: 100_000, output: 20_000, cacheRead: 0, cacheWrite: 0 };
    const estimated = telemetryFromHandoff({ wallMs: 1, tokens }, pricing);
    expect(estimated.costUsd).toBeCloseTo(0.6, 6);
    expect(estimated.costSource).toBe("token-estimate");
    expect(estimated.reportedTotalTokens).toBeUndefined();
    const stated = telemetryFromHandoff({ wallMs: 1, tokens, costUsd: 0.42 }, pricing);
    expect(stated.costUsd).toBe(0.42);
    expect(stated.costSource).toBe("harness");
    expect(telemetryFromHandoff({ wallMs: 1, tokens }).costSource).toBe("none");
  });

  it("keeps what the session said when it handed the work back, and nothing when it said nothing", () => {
    expect(telemetryFromHandoff({ wallMs: 1, summary: "\nBuilt it.\n\nNot tested at the peak.\n" }).summary).toBe(
      "Built it.\n\nNot tested at the peak.",
    );
    expect(telemetryFromHandoff({ wallMs: 1 })).not.toHaveProperty("summary");
    expect(telemetryFromHandoff({ wallMs: 1, summary: "  \n" })).not.toHaveProperty("summary");
  });
});

describe("running cells", () => {
  it("grades a reference cell without staging a workspace", async () => {
    const { opts, calls } = options("ref");
    const [cell] = cells(["reference"]);
    const outcome = await runCell(cell, opts);
    expect(outcome.kind).toBe("graded");
    expect(calls[0].opts.agent.provider).toBe("reference");
    expect(calls[0].opts.agent.workspaceOverrideDir).toBeUndefined();
    if (outcome.kind === "graded") expect(outcome.result.agent).toBeNull();
    expect(existsSync(cellPaths(opts.workRoot, cell.id).resultFile)).toBe(true);
  });

  it("stops a handoff cell at staged", async () => {
    const { opts, calls } = options("handoff");
    const outcome = await runCell(cells(["handoff"])[0], opts);
    expect(outcome.kind).toBe("staged");
    expect(calls).toHaveLength(0);
  });

  it("runs a CLI harness session and grades its workspace", async () => {
    const { opts, calls } = options("cli", {
      bins: { "claude-code": FAKE_BIN },
      sessionEnv: { FAKE_TRANSCRIPT: join(FIXTURES, "claude-code-skills-on.jsonl") },
    });
    const cell = cells(["claude-code"], ["cloudflare"])[0];
    const outcome = await runCell(cell, opts);
    expect(outcome.kind).toBe("graded");
    if (outcome.kind !== "graded") return;
    const r = outcome.result;
    expect(r.valid).toBe(true);
    expect(r.agent?.exit).toBe("completed");
    expect(r.agent?.turns).toBeGreaterThan(0);
    expect(calls[0].opts.session?.turns).toBe(r.agent?.turns);
    const p = cellPaths(opts.workRoot, cell.id);
    expect(existsSync(join(p.session, "transcript.jsonl"))).toBe(true);
    expect(existsSync(join(p.session, "command.json"))).toBe(true);
  });

  it("grades but invalidates a cell whose skills arm was contaminated", async () => {
    // A transcript with the Cloudflare plugin loaded, in a skills-off cell.
    const { opts } = options("leak", {
      bins: { "claude-code": FAKE_BIN },
      sessionEnv: { FAKE_TRANSCRIPT: join(FIXTURES, "claude-code-skills-on.jsonl") },
    });
    const outcome = await runCell(cells(["claude-code"], ["none"])[0], opts);
    expect(outcome.kind).toBe("graded");
    if (outcome.kind !== "graded") return;
    expect(outcome.result.valid).toBe(false);
    expect(outcome.result.invalidReasons!.length).toBeGreaterThan(0);
    expect(outcome.result.invalidReasons!.join(" ")).toMatch(/cloudflare/i);
  });

  it("invalidates a session that never reached the model", async () => {
    const { opts } = options("dead", { bins: { "claude-code": FAKE_BIN } });
    const outcome = await runCell(cells(["claude-code"], ["none"])[0], opts);
    if (outcome.kind !== "graded") throw new Error("expected a graded cell");
    expect(outcome.result.valid).toBe(false);
    expect(outcome.result.invalidReasons!.join(" ")).toMatch(/no start event|no model turn/);
  });
});

describe("running a matrix", () => {
  it("separates results, staged handoffs and infrastructure failures, and resumes", async () => {
    const { opts, calls } = options("matrix", {
      bins: { "claude-code": join(tmpRoot, "no-such-harness") },
    });
    const plan = cells(["reference", "handoff", "claude-code"]);
    const seen: string[] = [];
    const first = await runMatrix(plan, { ...opts, onCell: (o) => seen.push(o.kind) });

    expect(first.results.map((r) => r.cell.harness)).toEqual(["reference"]);
    expect(first.staged.map((s) => s.cell.harness)).toEqual(["handoff"]);
    expect(first.failed).toHaveLength(1);
    expect(first.failed[0].error).toMatch(/not found/);
    expect(seen.sort()).toEqual(["failed", "graded", "staged"]);
    expect(calls).toHaveLength(1);

    // Second run: the reference result is reused, the handoff cell is still
    // waiting (and was not re-staged), the failed cell is tried again.
    const handoffCell = first.staged[0];
    writeFileSync(join(handoffCell.paths.workspace, "marker.txt"), "agent work in progress");
    const second = await runMatrix(plan, opts);
    expect(second.resumed).toBe(1);
    expect(second.results).toHaveLength(1);
    expect(second.staged).toHaveLength(1);
    expect(existsSync(join(handoffCell.paths.workspace, "marker.txt"))).toBe(true);
    expect(second.failed).toHaveLength(1);
    expect(calls).toHaveLength(1);

    expect(collectCellResults(opts.workRoot).map((r) => r.cell.id)).toEqual([
      first.results[0].cell.id,
    ]);
    expect(collectCellResults(join(tmpRoot, "nowhere"))).toEqual([]);
  });

  it("honours a limit and reports what was not started", async () => {
    const { opts } = options("limit");
    const summary = await runMatrix(cells(["reference"], ["none"], 4), { ...opts, limit: 2 });
    expect(summary.results).toHaveLength(2);
    expect(summary.remaining).toBe(2);
  });

  it("runs sessions concurrently", async () => {
    const { opts } = options("conc");
    const summary = await runMatrix(cells(["handoff"], ["none"], 4), { ...opts, concurrency: 3 });
    expect(summary.staged).toHaveLength(4);
  });
});

describe("invalid cells in reports", () => {
  const [a, b] = cells(["claude-code"], ["none"], 2);
  const make = (cell: ExperimentCell, valid: boolean): CellResult => ({
    cell,
    result: fakeEvalResult(cell.taskId, valid ? "passed" : "failed"),
    agent: null,
    startedAt: "2026-12-09T00:00:00Z",
    finishedAt: "2026-12-09T00:10:00Z",
    ...(valid ? { valid: true } : { valid: false, invalidReasons: ["plugin cloudflare loaded in the skills-off arm"] }),
  });
  const results = [make(a, true), make(b, false)];

  it("are not counted", () => {
    expect(scoredCells(results)).toHaveLength(1);
    const [row] = summarizeVariants(results);
    expect(row.cells).toBe(1);
    expect(row.passRate).toBe(1);
  });

  it("are listed with their reasons", () => {
    const md = renderExperimentReport(results);
    expect(md).toContain("### Excluded cells");
    expect(md).toContain(b.id);
    expect(md).toContain("plugin cloudflare loaded in the skills-off arm");
    expect(renderExperimentReport([results[0]])).not.toContain("Excluded cells");
  });
});

describe("measurement warnings in reports", () => {
  const [a, b] = cells(["claude-code"], ["none"], 2);
  const make = (cell: ExperimentCell, warnings: string[] | null): CellResult => {
    const result = fakeEvalResult(cell.taskId, "passed");
    return {
      cell,
      result: warnings ? { ...result, usage: { ...(result.usage ?? {}), warnings } as NonNullable<EvalTaskResult["usage"]> } : result,
      agent: null,
      startedAt: "2026-12-10T00:00:00Z",
      finishedAt: "2026-12-10T00:10:00Z",
    };
  };

  it("are listed cell by cell, with how the cell was graded", () => {
    const md = renderExperimentReport([make(a, null), make(b, ["The peak check did not place about 7,500 calls a second\n into Durable Objects."])]);
    expect(md).toContain("### What the measurements leave open");
    expect(md).toContain("1 of 2 cells were measured with a warning.");
    expect(md).toContain(`- \`${b.id}\` (passed): The peak check did not place about 7,500 calls a second into Durable Objects.`);
    expect(md).not.toContain(`- \`${a.id}\``);
  });

  it("are no section at all when nothing was warned of", () => {
    expect(renderExperimentReport([make(a, null), make(b, [])])).not.toContain("leave open");
  });
});

describe("what sessions said", () => {
  const [a, b, c] = cells(["handoff"], ["none"], 3);
  const make = (cell: ExperimentCell, summary: string | undefined, failing: string[] = []): CellResult => {
    const result = fakeEvalResult(cell.taskId, failing.length ? "partial" : "passed");
    const check = (id: string, passed: boolean, advisory = false) => ({
      id,
      name: id,
      category: "functional" as const,
      passed,
      weight: 1,
      durationMs: 1,
      ...(advisory ? { advisory: true } : {}),
    });
    return {
      cell,
      result: {
        ...result,
        checks: [check("works", true), ...failing.map((id) => check(id, false)), check("only-noted", false, true)],
      },
      agent: telemetryFromHandoff({ wallMs: 60_000, summary }),
      startedAt: "2026-12-10T00:00:00Z",
      finishedAt: "2026-12-10T00:10:00Z",
      valid: true,
    };
  };

  it("are printed as written, beside how the cell was graded", () => {
    const text = renderSessionSummaries([
      make(b, "No alarms or timers.\n\nI took that over a background drain.", ["peak-throughput"]),
      make(a, "A background copy moves every account."),
      make(c, undefined),
    ]);
    expect(text).toContain("### What each session said");
    expect(text).toContain("Nothing here is graded or checked.");
    // In cell order, whatever order the results came in.
    expect(text.indexOf(`trial ${a.trial}`)).toBeLessThan(text.indexOf(`trial ${b.trial}`));
    expect(text).toContain(`#### ${a.taskId} · ${a.model} · none · trial ${a.trial}\n\nGraded: passed.\n\n> A background copy moves every account.`);
    // An advisory check that failed is not what the cell failed on.
    expect(text).toContain("Graded: partial, failing `peak-throughput`.\n\n> No alarms or timers.\n>\n> I took that over a background drain.");
    expect(text).not.toContain("only-noted");
    // A cell with nothing said is left out.
    expect(text).not.toContain(`trial ${c.trial}`);
  });

  it("are nothing at all when no session said anything", () => {
    expect(renderSessionSummaries([make(a, undefined)])).toBe("");
    expect(renderSessionSummaries([])).toBe("");
  });
});
