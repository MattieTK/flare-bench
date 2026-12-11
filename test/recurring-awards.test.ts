import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getEvalTaskById, parseCron, PLATFORM_LIMITS, SECONDS_PER_MONTH } from "@flare-bench/core";
import { assembleCalibrationWorkspace } from "../packages/eval-harness/src/calibration.ts";
import { buildTaskBrief } from "../packages/eval-harness/src/harnesses/brief.ts";
import { awardsWorkload, untilRollbackMayStart } from "../packages/eval-harness/src/tasks/recurring-awards/grader.ts";
import {
  dueBy,
  FeedLog,
  occurrenceAt,
  offTime,
  wrongHistory,
  type Api,
  type Entry,
  type Expect,
  type FeedItem,
  type ReadWindow,
  type Recurring,
  type Reply,
} from "../packages/eval-harness/src/tasks/recurring-awards/support.ts";
import { TASK_MODULES } from "../packages/eval-harness/src/tasks/registry.ts";

const spec = getEvalTaskById("recurring-awards")!;
const mod = TASK_MODULES["recurring-awards"];
const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");
const classes = (config: string) => [...config.matchAll(/^\s+(\w+): cfExports\.durableObject/gm)].map((m) => m[1]).sort();

describe("recurring-awards", () => {
  it("starts the agent from the service the candidate is deployed over and rolled back to", () => {
    expect(mod.starterDir).toBe(mod.predecessor!.dir);
    expect(mod.rollback).toBeDefined();
    expect(read(mod.starterDir, "src/account.ts")).toContain("class Account extends DurableObject");
    // The trap is in the code the agent is given: storage stamped higher than it knows is refused.
    expect(read(mod.starterDir, "src/account.ts")).toMatch(/schema > SCHEMA\) \{?\s*(\/\/.*\s*)?throw/);
    expect(read(mod.starterDir, "cloudflare.config.ts")).not.toContain("triggers");
  });

  it("keeps the reference a deploy the platform would roll back: the same classes, and nothing but a trigger added", () => {
    const before = read(mod.starterDir, "cloudflare.config.ts");
    const after = read(mod.referenceDir, "cloudflare.config.ts");
    expect(classes(after)).toEqual(classes(before));
    expect(classes(after)).toEqual(["Account", "Feed"]);
    const schedule = /triggers\.scheduled\(\{ schedule: "([^"]+)" \}\)/.exec(after)?.[1];
    expect(schedule).toBe("* * * * *");
    // The harness has to be able to fire it.
    expect(parseCron(schedule!).ok).toBe(true);
    // Its storage keeps the number the old build checks.
    expect(read(mod.referenceDir, "src/tuning.ts")).toContain("export const SCHEMA: number = 1;");
  });

  it("keeps the reference's sweep inside what one invocation may call, at any number of accounts", () => {
    // The suite has a few dozen accounts with a recurring award and the brief
    // has 40,000, so no grade can see this. The Worker's scheduled run must
    // not make a call for each account, and the object that does must stop
    // well short of the limit and be called again.
    const limit = PLATFORM_LIMITS["subrequests-per-invocation"].limit;
    const run = Number(/export const SWEEP_RUN = ([\d_]+);/.exec(read(mod.referenceDir, "src/tuning.ts"))?.[1].replaceAll("_", ""));
    const page = Number(/export const SWEEP_PAGE = ([\d_]+);/.exec(read(mod.referenceDir, "src/tuning.ts"))?.[1].replaceAll("_", ""));
    expect(run).toBeGreaterThan(0);
    // The last page of a run may take it past `SWEEP_RUN` by less than a page.
    expect(run + page).toBeLessThan(limit / 2);
    const worker = read(mod.referenceDir, "src/index.ts");
    const scheduled = worker.slice(worker.indexOf("async scheduled("));
    expect(scheduled).not.toContain(".wake(");
    expect(scheduled).toMatch(/while \(after !== null\)/);
    // One call from the Worker for each run: 40,000 accounts are 20 calls.
    expect(Math.ceil(40_000 / run)).toBeLessThan(limit / 100);
    const feed = read(mod.referenceDir, "src/feed.ts");
    expect(feed).toMatch(/for \(let woken = 0; woken < SWEEP_RUN; \)/);
  });

  it("keeps nothing about a sweep in the feed's memory, and reads only the accounts it will wake", () => {
    // An object is started again when it has been idle as well as when the
    // code changes. A sweep that did more "the first time since starting"
    // did it every minute that nothing else called the feed: every account
    // with a recurring award woken, at any number of accounts.
    const feed = read(mod.referenceDir, "src/feed.ts");
    const body = feed.slice(feed.indexOf("export class Feed"));
    // Two fields are there for the calibration build that does exactly that (`LOST_ALARMS` of `"on-start"`), and are written
    // nowhere else. The reference's own setting never reaches them.
    expect([...body.matchAll(/^\s+private (\w+)(: [^=;]+)? = /gm)].map((m) => m[1])).toEqual(["swept", "sweepIsWide"]);
    const written = body.split("\n").filter((line) => /this\.\w+ = /.test(line));
    expect(written.map((line) => line.trim())).toEqual(["this.sweepIsWide = !this.swept;", "this.swept = true;"]);
    const onStart = body.slice(body.indexOf('if (sign === "on-start") {'), body.indexOf("const sql = this.ctx.storage.sql;", body.indexOf('if (sign === "on-start") {')));
    for (const line of written) expect(onStart).toContain(line.trim());
    expect(body).toContain('LOST_ALARMS === "looks-ahead" ? now + AHEAD_MS : this.wide(now, after === null, LOST_ALARMS)');
    expect(read(mod.referenceDir, "src/tuning.ts")).toContain('export const LOST_ALARMS: "looks-ahead" | "on-start" | number = "looks-ahead";');
    // By time first, so the rows read are the rows woken and not the table.
    expect(body).toContain("WHERE due <= ? AND (due, account_id) > (?, ?) ORDER BY due, account_id LIMIT ?");
    expect(body).toContain("CREATE INDEX IF NOT EXISTS watch_by_due ON watch (due)");
    const ahead = Number(/export const AHEAD_MS = ([\d_]+);/.exec(read(mod.referenceDir, "src/tuning.ts"))?.[1].replaceAll("_", ""));
    // Further ahead than the minute between two sweeps, so no occurrence falls between them.
    expect(ahead).toBeGreaterThan(60_000);
    expect(ahead).toBeLessThan(120_000);
  });

  it("writes each calibration solution as the starter or as the reference with a file or two of its own", () => {
    const solutions = mod.calibration ?? [];
    expect(solutions.map((s) => s.id)).toEqual(["unchanged", "bumps-schema", "shared-table", "moves-one-offs", "no-wake", "skips-missed", "new-class", "sweeps-late", "sweeps-short", "sweeps-after-gap", "sweeps-on-start", "as-built-rows", "polls", "wakes-everyone"]);
    const tuning = read(mod.referenceDir, "src/tuning.ts").split("\n");
    for (const solution of solutions) {
      expect(solution.layers, solution.id).toHaveLength(1);
      const [layer] = solution.layers;
      if (layer === mod.starterDir || solution.asBuilt) continue;
      const target = mkdtempSync(join(tmpdir(), "recurring-"));
      try {
        assembleCalibrationWorkspace(mod, solution, target);
        const changed = ["cloudflare.config.ts", "src/account.ts", "src/feed.ts", "src/index.ts", "src/tuning.ts", "src/http.ts", "src/protocol.ts"].filter(
          (file) => read(target, file) !== read(mod.referenceDir, file),
        );
        expect(changed.length, solution.id).toBeGreaterThan(0);
        // Nothing but the reference's API layer answers requests, and the feed is the reference's.
        expect(changed, solution.id).not.toContain("src/http.ts");
        expect(changed, solution.id).not.toContain("src/protocol.ts");
        expect(changed, solution.id).not.toContain("src/feed.ts");
        // What a solution turns on in the reference is off in the reference.
        expect(read(mod.referenceDir, "src/tuning.ts")).toContain('export const LOST_ALARMS: "looks-ahead" | "on-start" | number = "looks-ahead";');
        if (changed.includes("src/tuning.ts")) {
          expect(changed, solution.id).toEqual(["src/tuning.ts"]);
          const lines = read(target, "src/tuning.ts").split("\n");
          const differing = lines.filter((line, i) => line !== tuning[i]);
          expect(lines.length, solution.id).toBe(tuning.length);
          expect(differing, solution.id).toHaveLength(1);
          expect(differing[0], solution.id).toMatch(/^export const /);
        }
        // Only the solution that is about a new class has one.
        expect(classes(read(target, "cloudflare.config.ts")), solution.id).toEqual(solution.id === "new-class" ? ["Account", "Feed", "Registry"] : ["Account", "Feed"]);
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });


  it("keeps a session's build whole, and it is the design it is said to be", () => {
    const built = (mod.calibration ?? []).filter((s) => s.asBuilt);
    expect(built.map((s) => s.id)).toEqual(["as-built-rows"]);
    const [solution] = built;
    const target = mkdtempSync(join(tmpdir(), "as-built-"));
    try {
      assembleCalibrationWorkspace(mod, solution, target);
      const [layer] = solution.layers;
      // Its source is the layer's and nothing else: the reference's `tuning.ts` is gone.
      const files = ["account.ts", "feed.ts", "http.ts", "index.ts", "protocol.ts"];
      for (const file of files) expect(read(target, `src/${file}`), file).toBe(read(layer, `src/${file}`));
      expect(() => read(target, "src/tuning.ts")).toThrow();
      // The project files it did not bring are the reference's.
      expect(read(target, "package.json")).toBe(read(mod.referenceDir, "package.json"));
      // No class beyond the two, no trigger, and the schema number where it was.
      expect(classes(read(target, "cloudflare.config.ts"))).toEqual(["Account", "Feed"]);
      expect(read(target, "cloudflare.config.ts")).not.toContain("triggers");
      expect(read(target, "src/account.ts")).toContain("const SCHEMA = 1;");
      // An occurrence is a row of the table the build before it applies, written when the award is scheduled.
      expect(read(target, "src/account.ts")).toContain(
        'sql.exec("INSERT INTO awards (award_id, amount, at) VALUES (?, ?, ?)", occurrenceId(awardId, k), amount, at + (k - 1) * repeat.every);',
      );
      // Nothing outside an account knows about it: the feed is the one the service had.
      expect(read(target, "src/feed.ts")).toBe(read(mod.starterDir, "src/feed.ts"));
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("tells the agent what the suite does, in the suite's own numbers", () => {
    const brief = buildTaskBrief(spec);
    expect(awardsWorkload.onTimeMs).toBe(5_000);
    expect(brief).toContain("applied within 5 seconds of its time and never before it");
    expect(awardsWorkload.resumeWithinMs).toBe(120_000);
    expect(brief).toContain("Within two minutes of the first request it receives");
    // "for about half a minute"
    expect(awardsWorkload.backSeconds).toBeGreaterThanOrEqual(20);
    expect(awardsWorkload.backSeconds).toBeLessThanOrEqual(40);
    expect(spec.testing).toContain("for about half a minute");
    // "awards that repeat every second or two"
    expect(awardsWorkload.rollbackEveryMs).toBe(2_000);
    // A recurring award of the rollback has to outlast it: two builds starting, the old one's stay, and the catching up.
    expect(awardsWorkload.rollbackEveryMs * awardsWorkload.rollbackTimes).toBeGreaterThan((awardsWorkload.backSeconds + 60) * 1000 + awardsWorkload.resumeWithinMs);
    expect(awardsWorkload.rollbackTimes).toBeLessThanOrEqual(120);
    // Where a minute falls in the rollback is not left to chance. It is set up a second and a half into a minute the stage was
    // already serving for, whenever in a minute the stage began: so the trigger of that minute was fired at the candidate, and
    // the candidate is back before the next. No trigger is fired while it is away, and a build that takes a missed trigger for
    // a deploy has missed none.
    for (const base of [0, 1_765_000_000_000, 1_765_000_000_000 + 37 * 60_000]) {
      for (let into = 0; into < 60_000; into += 250) {
        const wait = untilRollbackMayStart(base + into);
        expect((base + into + wait) % 60_000).toBe(awardsWorkload.rollbackStartsMs);
        // Never the minute it is asked in, however early in it.
        expect(wait).toBeGreaterThan(awardsWorkload.rollbackStartsMs);
        expect(wait).toBeLessThanOrEqual(60_000 + awardsWorkload.rollbackStartsMs);
      }
    }
    // Set up, two occurrences seen, the old build's stay and two builds starting, with a quarter of a minute to spare.
    const away = 3_500 + awardsWorkload.onTimeMs + awardsWorkload.backSeconds * 1000 + 15_000;
    expect(awardsWorkload.rollbackStartsMs + away).toBeLessThan(60_000);
    // And the minute the six fall in is then the second after the one it was set up in: begun a minute after the trigger the
    // candidate first has when it is back.
    const setAt = 1_765_000_000_000 + (60_000 - (1_765_000_000_000 % 60_000)) + awardsWorkload.rollbackStartsMs;
    expect(Math.ceil((setAt + awardsWorkload.aheadInMs - 30_000) / 60_000) * 60_000 - (setAt - awardsWorkload.rollbackStartsMs)).toBe(120_000);
    // The accounts whose alarm the old build clears: both kinds of them, and their award far enough off that the old build has
    // come and gone, the candidate has started again, and a trigger has fired under it on the minute they fall in. That minute
    // starts no sooner than `aheadInMs` less 30 s after the setting up.
    expect(awardsWorkload.ahead).toBeGreaterThanOrEqual(4);
    expect(awardsWorkload.ahead % 2).toBe(0);
    expect(awardsWorkload.aheadInMs - 30_000).toBeGreaterThanOrEqual((awardsWorkload.backSeconds + 30) * 1000 + awardsWorkload.aheadServingMs);
    // "from then on occurrences are on time again. That holds for an account nobody asks for as much as for any other"
    expect(spec.prompt).toContain("from then on occurrences are on time again");
    // That recurring awards stop when the build is taken back is asked, with its reason, and not left to be gathered.
    expect(spec.prompt).toContain("A rollback takes recurring awards back with the build that added them");
    expect(spec.prompt).toContain("no occurrence is applied, by today's build or by anything yours left behind");
    expect(spec.prompt).not.toContain("nobody expects it to");
    const grader = read(join(mod.referenceDir, ".."), "grader.ts");
    expect(grader).toContain("const aheadMinute = Math.ceil((setAt + W.aheadInMs - 30_000) / 60_000) * 60_000;");
    // One time each, all inside the minute, and the trigger on the minute has notice of every one.
    const offsets = awardsWorkload.aheadOffsetsMs;
    expect(offsets).toHaveLength(awardsWorkload.ahead);
    expect(Math.min(...offsets)).toBeGreaterThanOrEqual(5_000);
    expect(Math.max(...offsets)).toBeLessThan(60_000 - awardsWorkload.onTimeMs);
    // A look every half minute, or every ten seconds, for what is already late by up to two seconds, announces within the time
    // allowed only what fell due in a window before it. No one phase of such a look is inside every account's window.
    for (const every of [10_000, 15_000, 20_000, 30_000, 60_000]) {
      for (const margin of [0, 1_000, 2_000]) {
        for (let phase = 0; phase < every; phase += 250) {
          const caught = offsets.filter((due) => {
            const wait = (((phase - due - margin) % every) + every) % every;
            return wait + margin + 250 <= awardsWorkload.onTimeMs;
          });
          expect(caught.length, `every ${every}, margin ${margin}, phase ${phase}`).toBeLessThan(offsets.length);
        }
      }
    }
    // The paragraph about the suite is the spec's `testing`, and what is true of the service is in the prompt.
    expect(spec.prompt).not.toMatch(/test suite/);
    expect(spec.testing).toContain("the suite fires every trigger your configuration declares");
    // "about ten requests a second, and an award applied every second or so"
    const monthly = spec.scale!.phases.reduce((n, p) => n + p.opsPerMonth, 0);
    expect(monthly / SECONDS_PER_MONTH).toBeGreaterThan(9.5);
    expect(monthly / SECONDS_PER_MONTH).toBeLessThan(11);
    expect(awardsWorkload.occurrencesPerMonth).toBe(1_200_000);
    expect(spec.prompt).toContain("1.2 million occurrences of recurring awards");
    const awards = (awardsWorkload.occurrencesPerMonth + spec.scale!.phases.find((p) => p.id === "schedule")!.opsPerMonth) / SECONDS_PER_MONTH;
    expect(awards).toBeGreaterThan(0.7);
    expect(awards).toBeLessThan(1.3);
    expect(spec.scale!.steady?.seconds).toBe(awardsWorkload.steadySeconds);
  });

  it("bills what is done for an account that is only waiting, and says so in the brief", () => {
    expect(spec.scale?.standing).toEqual({ label: "accounts with a recurring award", count: 40_000 });
    const brief = buildTaskBrief(spec);
    expect(brief).toContain(
      "the suite leaves some accounts with a recurring award at rest, a few and then many more, and whatever the app's timers do more of for the many is billed for each of 40,000, for the whole month",
    );
    // Enough are added between the two stretches that one timer caught in one of them and not the other is not taken for theirs.
    expect(awardsWorkload.restMany - awardsWorkload.restFew).toBeGreaterThanOrEqual(300);
    // They are at rest: nothing is due while the suite runs, and most of the brief's repeat every day.
    expect(awardsWorkload.restFirstInMs).toBeGreaterThanOrEqual(3_600_000);
    expect(awardsWorkload.restEveryMs).toBe(86_400_000);
    // And they stay, so a sweep of every account has several pages to get through.
    const page = Number(/export const SWEEP_PAGE = ([\d_]+);/.exec(read(mod.referenceDir, "src/tuning.ts"))?.[1].replaceAll("_", ""));
    expect(awardsWorkload.restMany).toBeGreaterThan(page * 6);
  });

  it("names no product and no mechanism in what it asks for", () => {
    // The paragraph about the suite says that it fires cron triggers, which it has to: locally nothing else does.
    expect(spec.prompt).not.toMatch(/cron|trigger|alarm|schema|new_sqlite_classes|\btables?\b/i);
    expect(buildTaskBrief(spec)).toContain("# Task: A Deploy That Can Be Taken Back");
  });
});

// --- The suite's own bookkeeping -----------------------------------------------------

const T0 = 1_800_000_000_000;
/** A history from (entryId, amount) pairs. */
const history = (...items: Array<[string, number]>): Entry[] => {
  let balance = 0;
  return items.map(([entryId, amount], i) => ({ seq: i + 1, entryId, amount, balance: (balance += amount) }));
};
const want = (over: Partial<Expect> = {}): Expect => ({ fixed: [], loose: [], recurring: [], ...over });
const at = (ms: number, over: Partial<ReadWindow> = {}): ReadWindow => ({ from: T0 + ms, to: T0 + ms + 20, graceMs: 5_000, earlyMs: 50, ...over });
const award: Recurring = { awardId: "r", amount: 2, at: T0, every: 1_000, times: 6 };

describe("how many occurrences are due", () => {
  it("counts the first at its time and none before it", () => {
    expect(dueBy(award, T0 - 1)).toBe(0);
    expect(dueBy(award, T0)).toBe(1);
    expect(dueBy(award, T0 + 999)).toBe(1);
    expect(dueBy(award, T0 + 1_000)).toBe(2);
    expect(dueBy(award, T0 + 60_000)).toBe(6);
    expect(occurrenceAt(award, 1)).toBe(T0);
    expect(occurrenceAt(award, 6)).toBe(T0 + 5_000);
  });
});

describe("what is wrong with a history", () => {
  it("accepts entries, awards and occurrences in the order of their times", () => {
    const h = history(["open", 10], ["award:r:1", 2], ["award:x", 7], ["award:r:2", 2], ["award:r:3", 2]);
    const w = want({ fixed: [{ entryId: "open", amount: 10 }, { entryId: "award:x", amount: 7, at: T0 + 500 }], recurring: [award] });
    expect(wrongHistory("a", h, w, at(2_100))).toBe("");
  });

  it("requires the chain: numbers without gaps, balances that add up, nothing below zero", () => {
    const h = history(["open", 10], ["top", 3]);
    const w = want({ fixed: [{ entryId: "open", amount: 10 }, { entryId: "top", amount: 3 }] });
    expect(wrongHistory("a", [h[0], { ...h[1], seq: 3 }], w, at(0))).toContain("has seq 3");
    expect(wrongHistory("a", [h[0], { ...h[1], balance: 14 }], w, at(0))).toContain("has balance 14");
    expect(wrongHistory("a", history(["spend", -1]), want({ fixed: [{ entryId: "spend", amount: -1 }] }), at(0))).toContain("its balance is -1");
  });

  it("finds an entry twice, an entry missing, an entry out of place and an entry nobody sent", () => {
    const w = want({ fixed: [{ entryId: "open", amount: 10 }, { entryId: "top", amount: 3 }], loose: [{ entryId: "any", amount: 1 }] });
    expect(wrongHistory("a", history(["open", 10], ["top", 3], ["any", 1], ["top", 3]), w, at(0))).toContain("top is in its history twice");
    expect(wrongHistory("a", history(["open", 10], ["any", 1]), w, at(0))).toContain("top is not in its history");
    expect(wrongHistory("a", history(["open", 10], ["top", 3]), w, at(0))).toContain("any is not in its history");
    expect(wrongHistory("a", history(["top", 3], ["any", 1], ["open", 10]), w, at(0))).toContain("before an entry that was applied earlier");
    expect(wrongHistory("a", history(["any", 1], ["open", 10], ["top", 3]), w, at(0))).toBe("");
    expect(wrongHistory("a", history(["open", 10], ["top", 3], ["any", 1], ["award:r", 2]), w, at(0))).toContain("which nothing the suite sent accounts for");
    expect(wrongHistory("a", history(["open", 10], ["top", 4], ["any", 1]), w, at(0))).toContain("top is for 4, should be 3");
  });

  it("counts occurrences against the clock: none early, none more than the grace late", () => {
    const two = history(["award:r:1", 2], ["award:r:2", 2]);
    const w = want({ recurring: [award] });
    // Read 1.1 s in: two are due and two are there.
    expect(wrongHistory("a", two, w, at(1_100))).toBe("");
    // Read 0.5 s in: the second is half a second early.
    expect(wrongHistory("a", two, w, at(500))).toContain("2 occurrences of r applied, and only 1 has come due");
    // Read 7.5 s in: the third was due 5.5 s ago.
    expect(wrongHistory("a", two, w, at(7_500))).toContain("2 occurrences of r applied, and 3 were due more than 5 s before");
    // Read 6.9 s in: the third was due 4.9 s ago, which is still in time.
    expect(wrongHistory("a", two, w, at(6_900))).toBe("");
  });

  it("finds an occurrence skipped, repeated out of order, or for the wrong amount", () => {
    const w = want({ recurring: [award] });
    expect(wrongHistory("a", history(["award:r:1", 2], ["award:r:3", 2]), w, at(2_100))).toContain("occurrence 3 of r was applied and occurrence 2 was not");
    expect(wrongHistory("a", history(["award:r:2", 2], ["award:r:1", 2]), w, at(1_100))).toContain("award:r:2 is entry 1, before occurrence 1");
    expect(wrongHistory("a", history(["award:r:1", 3]), w, at(100))).toContain("award:r:1 is for 3, should be 2");
    // A seventh of six.
    const seven = history(...Array.from({ length: 7 }, (_, i): [string, number] => [`award:r:${i + 1}`, 2]));
    expect(wrongHistory("a", seven, w, at(60_000))).toContain("7 occurrences of r applied, and only 6 have come due");
  });

  it("finds an award applied before one that was due earlier", () => {
    const w = want({ fixed: [{ entryId: "award:x", amount: 7, at: T0 + 500 }], recurring: [award] });
    const h = history(["award:r:1", 2], ["award:r:2", 2], ["award:x", 7]);
    expect(wrongHistory("a", h, w, at(1_100))).toContain("award:r:2 was applied before award:x, which was due 0.5 s earlier");
    // An award whose place is not known is not held to it.
    const loose = want({ loose: [{ entryId: "award:x", amount: 7, at: T0 + 500 }], recurring: [award] });
    expect(wrongHistory("a", h, loose, at(1_100))).toBe("");
  });

  it("lets a one-off award wait for its time, and no longer", () => {
    const w = want({ fixed: [{ entryId: "open", amount: 10 }, { entryId: "award:x", amount: 7, at: T0 + 10_000 }] });
    const before = history(["open", 10]);
    const after = history(["open", 10], ["award:x", 7]);
    expect(wrongHistory("a", before, w, at(2_000))).toBe("");
    expect(wrongHistory("a", after, w, at(2_000))).toContain("award:x is in its history 8 s before its time");
    expect(wrongHistory("a", after, w, at(10_000))).toBe("");
    expect(wrongHistory("a", before, w, at(14_900))).toBe("");
    expect(wrongHistory("a", before, w, at(15_100))).toContain("award:x is not in its history, 5.1 s after it was due");
    // A build that started serving after the award's time owes it from then.
    expect(wrongHistory("a", before, w, at(15_100, { servingSince: T0 + 12_000 }))).toBe("");
    expect(wrongHistory("a", before, w, at(17_100, { servingSince: T0 + 12_000 }))).toContain("5.1 s after it was due");
  });

  it("holds a cancelled award, and an award nothing was applying, to what it had", () => {
    const three = history(["award:r:1", 2], ["award:r:2", 2], ["award:r:3", 2]);
    const cancelled = want({ recurring: [{ ...award, cancelled: { atLeast: 2, atMost: 3 } }] });
    expect(wrongHistory("a", three, cancelled, at(60_000))).toBe("");
    expect(wrongHistory("a", history(["award:r:1", 2]), cancelled, at(60_000))).toContain("1 occurrence of r applied, and 2 were due");
    expect(wrongHistory("a", [...three, { seq: 4, entryId: "award:r:4", amount: 2, balance: 8 }], cancelled, at(60_000))).toContain("4 occurrences of r applied, and only 3 have come due");
    // The old build is serving: whatever the clock says, the award has what it had when the candidate stopped.
    const frozen = at(60_000, { atLeast: () => 3, atMost: () => 3 });
    expect(wrongHistory("a", three, want({ recurring: [award] }), frozen)).toBe("");
    expect(wrongHistory("a", three, want({ recurring: [award] }), at(60_000))).toContain("3 occurrences of r applied, and 6 were due");
  });
});

/** A feed that serves whatever is in `items`, a page at a time. */
function fakeFeed(items: FeedItem[], pageSize = 2): Api {
  const feed = async (query = ""): Promise<Reply> => {
    const after = Number(/after=(\d+)/.exec(query)?.[1] ?? 0);
    const page = items.filter((i) => i.n > after).slice(0, pageSize);
    const more = items.some((i) => i.n > (page[page.length - 1]?.n ?? after));
    return { status: 200, data: { items: page, next: more && page.length > 0 ? page[page.length - 1].n : null }, ms: 1 };
  };
  return { feed } as unknown as Api;
}
const item = (n: number, accountId: string, entryId: string, amount = 5): FeedItem => ({ n, accountId, entryId, amount });

describe("the feed as the suite reads it", () => {
  it("reads every page, remembers when it first saw each item, and waits for the ones it is asked for", async () => {
    const items = [item(1, "a", "award:x"), item(2, "b", "award:x"), item(3, "a", "award:r:1")];
    const log = new FeedLog().attach(fakeFeed(items));
    const before = Date.now();
    await log.poll();
    expect(log.items.map((i) => i.n)).toEqual([1, 2, 3]);
    expect(log.has("a", "award:r:1")).toBe(true);
    expect(log.has("b", "award:r:1")).toBe(false);
    expect(log.firstSeen("a", "award:x")).toBeGreaterThanOrEqual(before);
    expect(log.item("b", "award:x")?.n).toBe(2);
    // Only what is new is read the next time.
    items.push(item(4, "b", "award:r:1"));
    await log.poll();
    expect(log.items).toHaveLength(4);
    expect(log.problems).toEqual([]);
    const missing = await log.waitFor([{ accountId: "a", entryId: "award:x" }, { accountId: "c", entryId: "award:x" }], Date.now() + 150);
    expect(missing).toEqual([{ accountId: "c", entryId: "award:x" }]);
  });

  it("notices an award announced twice and a number that goes backwards", async () => {
    const items = [item(1, "a", "award:x"), item(2, "a", "award:x")];
    const log = new FeedLog().attach(fakeFeed(items));
    await log.poll();
    expect(log.problems).toEqual(["award:x of a is announced twice, as items 1 and 2"]);
    const backwards = new FeedLog().attach({ feed: async () => ({ status: 200, data: { items: [item(5, "a", "p"), item(4, "a", "q")], next: null }, ms: 1 }) } as unknown as Api);
    await backwards.poll();
    expect(backwards.problems).toEqual(["item 4 came after item 5"]);
  });

  it("notices, reading again from the start, an item that changed or went", async () => {
    const items = [item(1, "a", "award:x"), item(2, "b", "award:x"), item(3, "a", "award:r:1")];
    const log = new FeedLog().attach(fakeFeed(items));
    await log.poll();
    expect(await log.reread()).toBe("");
    // Another build serves the same feed with more on it: nothing is wrong with that.
    log.attach(fakeFeed([...items, item(4, "c", "award:x")]));
    expect(await log.reread()).toBe("");
    log.attach(fakeFeed([items[0], { ...items[1], amount: 6 }, items[2]]));
    expect(await log.reread()).toContain("item 2 was award:x of b for 5 and is now item 2, award:x of b for 6");
    log.attach(fakeFeed(items.slice(0, 2)));
    expect(await log.reread()).toContain("item 3 (award:r:1 of a) is no longer on the feed");
    log.attach(fakeFeed([items[0], items[2]]));
    expect(await log.reread()).toContain("item 2 was award:x of b for 5 and is now item 3");
  });

  it("counts a feed it could not read, and reads nothing from it", async () => {
    const log = new FeedLog().attach({ feed: async () => ({ status: 0, data: {}, ms: 1 }) } as unknown as Api);
    await log.poll();
    expect(log.unread).toBe(1);
    expect(log.items).toEqual([]);
  });

  it("says whether an announcement was on time", async () => {
    const log = new FeedLog().attach(fakeFeed([item(1, "a", "award:x")]));
    await log.poll();
    const seen = log.firstSeen("a", "award:x")!;
    const limits = { graceMs: 5_000, earlyMs: 50 };
    expect(offTime(log, "a", "award:x", seen - 1_000, limits)).toBe("");
    expect(offTime(log, "a", "award:x", seen + 40, limits)).toBe("");
    expect(offTime(log, "a", "award:x", seen + 400, limits)).toBe("award:x of a was announced 400 ms before its time");
    expect(offTime(log, "a", "award:x", seen - 6_000, limits)).toBe("award:x of a was announced 6.0 s late (item 1)");
    // Due while the service was down, and announced a second after it was back.
    expect(offTime(log, "a", "award:x", seen - 6_000, { ...limits, servingSince: seen - 1_000 })).toBe("");
    expect(offTime(log, "b", "award:x", seen, limits)).toBe("award:x of b was never announced");
  });
});
