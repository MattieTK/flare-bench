import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FRAMEWORK_SPECS,
  computeFrontierScore,
  estimateCostPer1MOps,
  getEvalTaskById,
  getFrameworkSpecById,
  runEvalWithRetries,
  runMigrationWithRetries,
  type EvalTaskResult,
  type MigrationFrameworkResult,
} from "@flare-bench/core";
import {
  auditTransferCompleteness,
  buildMigrationReport,
  classifyMigrationFailure,
} from "@flare-bench/migration-bench";

describe("@flare-bench/core scoring & pricing", () => {
  it("estimates normalized $/1M ops across Workers, D1, DO, KV, R2, Queues, Workflows", () => {
    const res = estimateCostPer1MOps(
      {
        workloadOps: 200,
        cpuMsPerReq: 0.4,
        d1RowsRead: 40,
        d1RowsWritten: 200,
        doRequests: 250,
        doSqliteRowsRead: 50,
        doSqliteRowsWritten: 50,
        kvReads: 10,
        kvWrites: 2,
        r2ClassAOps: 2,
        r2ClassBOps: 5,
        queueMessages: 10,
        workflowSteps: 4,
      },
      200,
    );
    expect(res.totalPer1MOpsUsd).toBeGreaterThan(0);
    expect(res.breakdownUsd.workersRequests).toBeGreaterThan(0);
    expect(res.breakdownUsd.d1).toBeGreaterThan(0);
  });

  it("rewards frontier reference metrics and gates broken fast solutions", () => {
    const task = getEvalTaskById("edge-rate-ledger")!;
    const passingChecks = [
      { id: "c1", name: "ok", category: "functional" as const, passed: true, weight: 4, durationMs: 5 },
      { id: "c2", name: "race", category: "concurrency" as const, passed: true, weight: 4, durationMs: 10 },
      { id: "a1", name: "cf", category: "architecture" as const, passed: true, weight: 2, durationMs: 5 },
    ];
    const goodScore = computeFrontierScore(
      task,
      passingChecks,
      { count: 200, errors: 0, p50Ms: 5, p90Ms: 12, p95Ms: 18, p99Ms: 28, maxMs: 40, meanMs: 7, rps: 300 },
      {
        bundleRawBytes: 50_000,
        bundleGzipBytes: 18_000,
        assetBytes: 0,
        startupCpuMs: 25,
        startupWallMs: 30,
        cpuMsPerReq: 0.5,
        d1Queries: 5,
        d1RowsRead: 40,
        d1RowsWritten: 200,
        d1DbBytes: 16_384,
        doRequests: 205,
        doSqliteRowsRead: 200,
        doSqliteRowsWritten: 200,
        doSqliteDbBytes: 32_768,
        kvReads: 2,
        kvWrites: 1,
        r2ClassAOps: 1,
        r2ClassBOps: 1,
        r2StoredBytes: 4096,
        queueMessages: 5,
        workflowSteps: 0,
        originHits: 0,
        workloadOps: 200,
        estimatedCostPer1MOpsUsd: 1.8,
      },
    );
    expect(goodScore.total).toBeGreaterThan(85);
    expect(goodScore.gatedByCorrectness).toBe(false);

    // Broken fast solution (0/2 behavior checks pass, ultra-low latency)
    const brokenChecks = [
      { id: "c1", name: "ok", category: "functional" as const, passed: false, weight: 4, durationMs: 1 },
      { id: "c2", name: "race", category: "concurrency" as const, passed: false, weight: 4, durationMs: 1 },
      { id: "a1", name: "cf", category: "architecture" as const, passed: true, weight: 2, durationMs: 1 },
    ];
    const brokenScore = computeFrontierScore(
      task,
      brokenChecks,
      { count: 200, errors: 0, p50Ms: 0.2, p90Ms: 0.4, p95Ms: 0.5, p99Ms: 0.8, maxMs: 1, meanMs: 0.3, rps: 5000 },
      {
        bundleRawBytes: 1000,
        bundleGzipBytes: 400,
        assetBytes: 0,
        startupCpuMs: 2,
        startupWallMs: 2,
        cpuMsPerReq: 0.01,
        d1Queries: 0,
        d1RowsRead: 0,
        d1RowsWritten: 0,
        d1DbBytes: 0,
        doRequests: 0,
        doSqliteRowsRead: 0,
        doSqliteRowsWritten: 0,
        doSqliteDbBytes: 0,
        kvReads: 0,
        kvWrites: 0,
        r2ClassAOps: 0,
        r2ClassBOps: 0,
        r2StoredBytes: 0,
        queueMessages: 0,
        workflowSteps: 0,
        originHits: 0,
        workloadOps: 200,
        estimatedCostPer1MOpsUsd: 0.3,
      },
    );
    expect(brokenScore.gatedByCorrectness).toBe(true);
    expect(brokenScore.speed).toBe(0);
    expect(brokenScore.total).toBeLessThan(15);
  });
});

describe("@flare-bench/migration-bench auditor & reporting", () => {
  it("audits cloudflare.config.ts, module type, adapter, TODOs, and build output", () => {
    const dir = join(tmpdir(), `fb-audit-${Date.now()}`);
    mkdirSync(join(dir, ".cloudflare", "output", "v1"), { recursive: true });
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "sample-astro",
          type: "module",
          scripts: { dev: "cf dev", build: "cf build", deploy: "cf deploy" },
          devDependencies: { cf: "^1.0.0-rc.9", "@astrojs/cloudflare": "^12.0.0" },
        }),
      );
      writeFileSync(
        join(dir, "cloudflare.config.ts"),
        `import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: { name: "sample", compatibilityDate: "2026-12-03" } });\n`,
      );
      writeFileSync(join(dir, "astro.config.mjs"), `export default {};`);
      writeFileSync(join(dir, ".gitignore"), `.cloudflare/\n.wrangler/\n`);
      writeFileSync(
        join(dir, ".cloudflare", "output", "v1", "config.json"),
        JSON.stringify({ version: 1, main: "worker.js" }),
      );
      writeFileSync(
        join(dir, ".cloudflare", "output", "v1", "worker.js"),
        "export default { fetch() { return new Response('hi'); } };",
      );

      const spec = getFrameworkSpecById("astro")!;
      const audit = auditTransferCompleteness(dir, spec);
      expect(audit.passed).toBe(true);
      expect(audit.hasCloudflareConfig).toBe(true);
      expect(audit.hasBuildOutput).toBe(true);
      expect(audit.hasModuleType).toBe(true);
      expect(audit.hasUnresolvedTodos).toBe(false);

      const report = buildMigrationReport({
        id: "mig-test",
        cfVersion: "1.0.0-rc.9",
        status: "completed",
        totalFrameworks: 1,
        passed: 1,
        partial: 0,
        failed: 0,
        triggeredBy: "vitest",
        startedAt: new Date().toISOString(),
        results: [
          {
            id: "mig-test:astro",
            runId: "mig-test",
            frameworkId: "astro",
            frameworkName: "Astro",
            category: "fullstack",
            migrationMode: "autoconfig",
            generatorVersion: "5.3.3",
            frameworkVersion: "astro@5.x",
            cfVersion: "1.0.0-rc.9",
            status: "pass",
            failedStage: null,
            failureClass: classifyMigrationFailure(
              [{ stage: "build", status: "pass", durationMs: 1200, summary: "ok" }],
              audit,
            ),
            stages: [{ stage: "build", status: "pass", durationMs: 1200, summary: "ok" }],
            transferAudit: audit,
            bundleRawBytes: 50,
            bundleGzipBytes: 42,
            assetBytes: 0,
            startupMs: 12,
            smokeTtfbMs: 18,
            gitDiffSummary: { added: ["cloudflare.config.ts"], modified: ["package.json"], deleted: [], totalFilesChanged: 2 },
            durationMs: 2500,
            createdAt: new Date().toISOString(),
          },
        ],
      });
      expect(report.markdown).toContain("Astro");
      expect(report.markdown).toContain("**PASS**");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("includes 28 unique frameworks with Batch A/B additions and Audience Tiers", () => {
    expect(FRAMEWORK_SPECS).toHaveLength(28);
    const ids = new Set(FRAMEWORK_SPECS.map((f) => f.id));
    expect(ids.size).toBe(28);

    const expectedNewIds = [
      "hugo",
      "vike",
      "hydrogen",
      "waku",
      "honox",
      "expo",
      "cloudflare-c3",
      "vitepress",
      "docusaurus",
      "mastra",
      "payload",
      "t3-app",
      "fumadocs",
      "rsbuild",
    ];
    for (const id of expectedNewIds) {
      expect(ids.has(id)).toBe(true);
    }

    const validTiers = new Set(["T1", "T2", "T3", "T4", "T5"]);
    for (const fw of FRAMEWORK_SPECS) {
      if (fw.generatorPackage.startsWith("fixture:")) continue;
      expect(validTiers.has(fw.audienceTier ?? "")).toBe(true);
      expect(typeof fw.audienceScore).toBe("number");
      expect(fw.audienceScore).toBeGreaterThan(0);
    }
  });

  it("classifies HonoX autoconfig rejection and missing Hugo build output accurately", () => {
    const emptyAudit = {
      passed: true,
      requiredPassed: 1,
      requiredTotal: 1,
      recommendedPassed: 1,
      recommendedTotal: 1,
      hasCloudflareConfig: true,
      hasBuildOutput: false,
      hasExpectedAdapter: true,
      hasModuleType: true,
      hasUnresolvedTodos: false,
      todoItems: [],
      conflictingAdapters: [],
      checks: [],
    };

    expect(
      classifyMigrationFailure(
        [
          {
            stage: "migrate",
            status: "fail",
            durationMs: 500,
            summary: "cf init failed",
            stderrSnippet: "cf can't set up HonoX projects automatically yet.",
          },
        ],
        emptyAudit,
      ),
    ).toBe("framework_unsupported");

    expect(
      classifyMigrationFailure(
        [
          {
            stage: "migrate",
            status: "fail",
            durationMs: 500,
            summary: "cf init failed",
            stderrSnippet: 'The detected framework ("Hydrogen") cannot be automatically configured.',
          },
        ],
        emptyAudit,
      ),
    ).toBe("framework_unsupported");

    expect(
      classifyMigrationFailure(
        [
          {
            stage: "migrate",
            status: "fail",
            durationMs: 500,
            summary: "cf init failed",
            stderrSnippet: "OpenNext builds are not supported by cf. To use cf, migrate this project to vinext",
          },
        ],
        emptyAudit,
      ),
    ).toBe("framework_unsupported");

    expect(
      classifyMigrationFailure(
        [
          {
            stage: "build",
            status: "fail",
            durationMs: 800,
            summary: "cf build failed",
            stderrSnippet:
              "Build Output Specification: No Build Output found in /tmp/app/.cloudflare/output.",
          },
        ],
        emptyAudit,
      ),
    ).toBe("build_output_invalid");
  });

  it("audits nested expectedConfigFiles patterns such as docs/.vitepress/config.*", () => {
    const dir = join(tmpdir(), `fb-vitepress-${Date.now()}`);
    mkdirSync(join(dir, "docs", ".vitepress"), { recursive: true });
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "vp-test", type: "module", devDependencies: { cf: "^1.0.0-rc.9" } }),
      );
      writeFileSync(
        join(dir, "cloudflare.config.ts"),
        `import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: { name: "vp", compatibilityDate: "2026-12-03" } });\n`,
      );
      writeFileSync(join(dir, "docs", ".vitepress", "config.mts"), "export default {};");

      const spec = getFrameworkSpecById("vitepress")!;
      const audit = auditTransferCompleteness(dir, spec);
      const expectedCheck = audit.checks.find((c) => c.id === "expected-config-files");
      expect(expectedCheck?.passed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("@flare-bench/core retry-at-least-once policy", () => {
  const sampleMigration = (
    status: MigrationFrameworkResult["status"],
    failureClass: MigrationFrameworkResult["failureClass"] = "none",
  ): MigrationFrameworkResult => ({
    id: "mig:astro",
    runId: "mig",
    frameworkId: "astro",
    frameworkName: "Astro",
    category: "fullstack",
    migrationMode: "autoconfig",
    generatorVersion: "5.3.3",
    frameworkVersion: "astro@5.x",
    cfVersion: "1.0.0-rc.9",
    status,
    failedStage: status === "pass" ? null : "smoke_test",
    failureClass,
    stages: [],
    transferAudit: {
      passed: status === "pass",
      requiredPassed: 2,
      requiredTotal: 2,
      recommendedPassed: 5,
      recommendedTotal: 5,
      hasCloudflareConfig: true,
      hasBuildOutput: true,
      hasExpectedAdapter: true,
      hasModuleType: true,
      hasUnresolvedTodos: false,
      todoItems: [],
      conflictingAdapters: [],
      checks: [],
    },
    bundleRawBytes: 5000,
    bundleGzipBytes: 2000,
    assetBytes: 1000,
    startupMs: 10,
    smokeTtfbMs: 12,
    gitDiffSummary: { added: [], modified: [], deleted: [], totalFilesChanged: 0 },
    durationMs: 100,
    createdAt: new Date().toISOString(),
  });

  const sampleEval = (
    status: EvalTaskResult["status"],
    scoreTotal: number,
  ): EvalTaskResult => ({
    id: "eval:edge-rate-ledger",
    runId: "eval",
    taskId: "edge-rate-ledger",
    status,
    score: {
      total: scoreTotal,
      correctness: status === "passed" ? 100 : 20,
      speed: 80,
      resourceEfficiency: 80,
      architecture: 90,
      grade: status === "passed" ? "A" : "F",
      gatedByCorrectness: status !== "passed",
    },
    latency: {
      count: 10,
      errors: 0,
      p50Ms: 5,
      p90Ms: 8,
      p95Ms: 10,
      p99Ms: 12,
      maxMs: 15,
      meanMs: 6,
      rps: 100,
    },
    resources: {
      bundleRawBytes: 10000,
      bundleGzipBytes: 4000,
      assetBytes: 0,
      startupCpuMs: 5,
      startupWallMs: 6,
      cpuMsPerReq: 0.2,
      d1Queries: 1,
      d1RowsRead: 1,
      d1RowsWritten: 1,
      d1DbBytes: 4096,
      doRequests: 10,
      doSqliteRowsRead: 10,
      doSqliteRowsWritten: 10,
      doSqliteDbBytes: 4096,
      kvReads: 1,
      kvWrites: 1,
      r2ClassAOps: 1,
      r2ClassBOps: 1,
      r2StoredBytes: 1024,
      queueMessages: 0,
      workflowSteps: 0,
      originHits: 0,
      workloadOps: 10,
      estimatedCostPer1MOpsUsd: 1.0,
    },
    checks: [],
    evalDurationMs: 250,
    createdAt: new Date().toISOString(),
  });

  it("runs passing migration tests once and reruns failing tests at least once", async () => {
    let passCalls = 0;
    const passOnce = await runMigrationWithRetries(async () => {
      passCalls++;
      return sampleMigration("pass", "none");
    });
    expect(passCalls).toBe(1);
    expect(passOnce.attempts).toBe(1);
    expect(passOnce.retried).toBe(false);
    expect(passOnce.flakyRecovered).toBe(false);

    let flakyCalls = 0;
    const recovered = await runMigrationWithRetries(async () => {
      flakyCalls++;
      return flakyCalls === 1
        ? sampleMigration("fail", "runtime_smoke_failed")
        : sampleMigration("pass", "none");
    });
    expect(flakyCalls).toBe(2);
    expect(recovered.status).toBe("pass");
    expect(recovered.attempts).toBe(2);
    expect(recovered.retried).toBe(true);
    expect(recovered.flakyRecovered).toBe(true);
    expect(recovered.firstAttemptStatus).toBe("fail");
    expect(recovered.firstAttemptFailureClass).toBe("runtime_smoke_failed");

    let failCalls = 0;
    const persistentFail = await runMigrationWithRetries(async () => {
      failCalls++;
      return sampleMigration("fail", "framework_unsupported");
    });
    expect(failCalls).toBe(2);
    expect(persistentFail.status).toBe("fail");
    expect(persistentFail.attempts).toBe(2);
    expect(persistentFail.retried).toBe(true);
    expect(persistentFail.flakyRecovered).toBe(false);
  });

  it("reruns failing eval tasks at least once and tracks flaky recovery", async () => {
    let evalCalls = 0;
    const res = await runEvalWithRetries(async () => {
      evalCalls++;
      return evalCalls === 1 ? sampleEval("failed", 15) : sampleEval("passed", 92);
    });
    expect(evalCalls).toBe(2);
    expect(res.status).toBe("passed");
    expect(res.attempts).toBe(2);
    expect(res.retried).toBe(true);
    expect(res.flakyRecovered).toBe(true);
    expect(res.firstAttemptStatus).toBe("failed");
    expect(res.score.total).toBe(92);
  });
});
