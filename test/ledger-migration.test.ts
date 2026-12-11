import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getEvalTaskById, SECONDS_PER_MONTH } from "@flare-bench/core";
import { referenceFingerprint } from "../packages/eval-harness/src/baseline.ts";
import { assembleCalibrationWorkspace } from "../packages/eval-harness/src/calibration.ts";
import { buildTaskBrief } from "../packages/eval-harness/src/harnesses/brief.ts";
import { ledgerWorkload } from "../packages/eval-harness/src/tasks/ledger-migration/grader.ts";
import { TASK_MODULES } from "../packages/eval-harness/src/tasks/registry.ts";

const spec = getEvalTaskById("ledger-migration")!;
const mod = TASK_MODULES["ledger-migration"];
const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");
const workerName = (dir: string) => /name:\s*"([^"]+)"/.exec(read(dir, "cloudflare.config.ts"))?.[1];

describe("tasks with a predecessor", () => {
  it("have a project to run as the live service, and only they check an upgrade", () => {
    for (const [taskId, m] of Object.entries(TASK_MODULES)) {
      if (m.afterUpgrade) expect(m.predecessor, `${taskId} checks an upgrade from nothing`).toBeDefined();
      if (!m.predecessor) continue;
      expect(existsSync(join(m.predecessor.dir, "package.json")), taskId).toBe(true);
      expect(existsSync(join(m.predecessor.dir, "cloudflare.config.ts")), taskId).toBe(true);
      // Durable Object data is found again by the Worker's name: a reference under another name starts empty.
      expect(workerName(m.referenceDir), taskId).toBe(workerName(m.predecessor.dir));
    }
  });

  it("leave the fingerprint of every other task as it was", () => {
    // The stored baselines of tasks without a predecessor are compared with
    // their fingerprints in efficiency-score.test.ts; here, that the
    // predecessor is part of this one's.
    expect(mod.predecessor).toBeDefined();
    expect(referenceFingerprint("ledger-migration")).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("ledger-migration", () => {
  it("starts the agent from the service the candidate is deployed over", () => {
    expect(mod.starterDir).toBe(mod.predecessor!.dir);
    // The starter is a working service, not an empty Worker.
    expect(read(mod.starterDir, "src/ledger.ts")).toContain("class Ledger extends DurableObject");
    expect(read(mod.starterDir, "cloudflare.config.ts")).toContain("Ledger: cfExports.durableObject");
  });

  it("keeps the old class in the reference, under its name, beside the new one", () => {
    const config = read(mod.referenceDir, "cloudflare.config.ts");
    expect(config).toContain("Ledger: cfExports.durableObject");
    expect(config).toContain("Account: cfExports.durableObject");
    expect(config).not.toMatch(/state:\s*"(renamed|deleted|transferred)"/);
  });

  it("does not change the API layer between the service and the reference", () => {
    for (const file of ["src/http.ts", "src/protocol.ts"]) {
      expect(read(mod.referenceDir, file), file).toBe(read(mod.starterDir, file));
    }
  });

  it("writes each calibration solution as the reference with its tuning changed, as the starter, or as somebody's build", () => {
    const reference = read(mod.referenceDir, "src/tuning.ts").split("\n");
    for (const solution of mod.calibration ?? []) {
      expect(solution.layers).toHaveLength(1);
      const [layer] = solution.layers;
      if (layer === mod.starterDir || solution.asBuilt) continue;
      const changed = read(layer, "src/tuning.ts").split("\n");
      expect(changed.length, solution.id).toBe(reference.length);
      const differing = changed.filter((line, i) => line !== reference[i]);
      expect(differing.length, solution.id).toBeGreaterThan(0);
      expect(differing.length, solution.id).toBeLessThanOrEqual(2);
      for (const line of differing) expect(line, solution.id).toMatch(/^export const /);
    }
  });

  it("keeps a session's build whole: none of the reference's code is left in its project", () => {
    const built = (mod.calibration ?? []).filter((s) => s.asBuilt);
    expect(built.map((s) => s.id)).toEqual(["as-built-lazy"]);
    for (const solution of built) {
      const target = mkdtempSync(join(tmpdir(), "as-built-"));
      try {
        assembleCalibrationWorkspace(mod, solution, target);
        const [layer] = solution.layers;
        // Its source is the layer's and nothing else: the reference's `tuning.ts` is gone.
        expect(readdirSync(join(target, "src")).sort()).toEqual(readdirSync(join(layer, "src")).sort());
        for (const file of readdirSync(join(layer, "src"))) expect(read(target, `src/${file}`), file).toBe(read(layer, `src/${file}`));
        expect(readdirSync(join(target, "src"))).not.toContain("tuning.ts");
        // The project files it did not bring are the reference's.
        expect(read(target, "package.json")).toBe(read(mod.referenceDir, "package.json"));
        // It answers the same API: the session did not touch the protocol.
        expect(read(target, "src/protocol.ts")).toBe(read(mod.starterDir, "src/protocol.ts"));
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it("tells the agent what the suite does, in the suite's own numbers", () => {
    const brief = buildTaskBrief(spec);
    const accounts = Object.values(ledgerWorkload.old).reduce((a, b) => a + b, 0) + 2;
    // "about 11,000 accounts"
    expect(accounts).toBeGreaterThan(10_500);
    expect(accounts).toBeLessThan(11_500);
    expect(brief).toContain("gives it about 11,000 accounts");
    expect(ledgerWorkload.moveSeconds).toBe(180);
    expect(brief).toContain("no sooner than three minutes after your build starts");
    // 2 million accounts in 8 hours is 11,400 in 164 seconds: three minutes is more.
    expect((8 * 3600 * accounts) / 2_000_000).toBeLessThan(ledgerWorkload.moveSeconds);
    expect(ledgerWorkload.peakUnused).toBe(0.5);
    expect(brief).toContain("half of it is for accounts nobody has asked for since your build started");
    // The paragraph is the spec's `testing`, so that a variant can leave it out.
    expect(spec.testing).toContain("no sooner than three minutes after your build starts");
    expect(spec.prompt).not.toMatch(/test suite|three minutes/);
    // What is true of the service is in the brief both variants share: work done once is in no monthly bill.
    // (Pilot 10: with it said only beside the suite, a session without that paragraph built no move, to save the bill.)
    expect(spec.prompt).toContain("Whatever your build does once with the existing data, however it does it, is not part of the monthly bill.");
    expect(brief).toContain("half of its requests are for accounts nobody has used since your change went out");
    expect(ledgerWorkload.peakPostsPerSecond).toBe(5_000);
    expect(ledgerWorkload.peakReadsPerSecond).toBe(10_000);
    expect(brief).toContain("5,000 entries and 10,000 balance reads a second");
    // "ordinarily about 65 requests a second"
    const monthly = spec.scale!.phases.reduce((n, p) => n + p.opsPerMonth, 0);
    expect(Math.round(monthly / SECONDS_PER_MONTH)).toBeGreaterThanOrEqual(63);
    expect(Math.round(monthly / SECONDS_PER_MONTH)).toBeLessThanOrEqual(67);
  });

  it("has enough unused accounts for half of every stretch of the peak", () => {
    const perSecond = (ledgerWorkload.peakPostsPerSecond + ledgerWorkload.peakReadsPerSecond) * ledgerWorkload.peakUnused;
    const needed = ledgerWorkload.peakFractions.reduce((n, f) => n + perSecond * f * ledgerWorkload.peakSeconds, 0);
    expect(needed).toBe(10_500);
    expect(ledgerWorkload.old.peak).toBeGreaterThanOrEqual(needed + 100);
  });

  it("states the peak and the budget in the brief, and names no product in either", () => {
    const brief = buildTaskBrief(spec);
    expect(brief).toContain("## Peak traffic");
    expect(brief).toContain("## Cost budget");
    expect(brief).toContain("# Task: A Ledger That Outgrew One Object");
    const told = brief.slice(0, brief.indexOf("## Ground rules"));
    // The service is described as what it is: a Durable Object. No limit is given.
    expect(told).not.toMatch(/1,000 requests|per-object limit|shard/i);
  });
});
