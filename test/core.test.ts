import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEV_DEP_CLI_DISCOUNT,
  FRAMEWORK_SPECS,
  NPM_DOWNLOADS_SNAPSHOT,
  buildMigrationTrendSeries,
  computeFrontierScore,
  computeMigrationRunScore,
  diffMigrationRuns,
  estimateCostPer1MOps,
  getEvalTaskById,
  getFrameworkSpecById,
  runEvalWithRetries,
  runMigrationWithRetries,
  type EvalTaskResult,
  type MigrationFrameworkResult,
  type MigrationResultLite,
  type MigrationRunWithLiteResults,
} from "@flare-bench/core";
import {
  auditTransferCompleteness,
  buildMigrationReport,
  classifyMigrationFailure,
  resolveCfBin,
} from "@flare-bench/migration-bench";
import {
  buildAppUrl,
  buildMigrationDetailHash,
  parseAppUrl,
  parseEvalTaskHash,
  parseEvalsHash,
  parseMigrationDetailHash,
} from "../src/web/utils/router.ts";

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

  it("includes 28 unique frameworks ranked by npm downloads with T3 weighted dependency attribution", () => {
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
    const ranked = FRAMEWORK_SPECS.filter(
      (fw) => fw.popularity?.npmRank !== null && fw.popularity?.npmRank !== undefined,
    );
    expect(ranked).toHaveLength(26);
    expect(ranked[0].id).toBe("vite-react");

    for (let i = 0; i < ranked.length; i++) {
      const fw = ranked[i];
      expect(fw.popularity?.npmRank).toBe(i + 1);
      expect(validTiers.has(fw.audienceTier ?? "")).toBe(true);
      expect(typeof fw.audienceScore).toBe("number");
      expect(fw.audienceScore).toBeGreaterThan(0);
      if (i > 0) {
        expect(ranked[i - 1].popularity?.popularityScore ?? 0).toBeGreaterThanOrEqual(
          fw.popularity?.popularityScore ?? 0,
        );
      }
    }

    const hugo = getFrameworkSpecById("hugo")!;
    expect(hugo.popularity?.method).toBe("non-npm");
    expect(hugo.popularity?.npmRank).toBeNull();
    expect(hugo.popularity?.popularityScore).toBeNull();

    const fixture = getFrameworkSpecById("wrangler-complex")!;
    expect(fixture.popularity?.method).toBe("fixture");
    expect(fixture.popularity?.npmRank).toBeNull();
    expect(fixture.popularity?.popularityScore).toBeNull();

    const t3 = getFrameworkSpecById("t3-app")!;
    expect(t3.popularity?.method).toBe("weighted-dependencies");
    expect(t3.popularity?.baselineGeneratorPackage).toBe("create-next-app");
    const weightsSum = (t3.popularity?.dependencyBreakdown ?? []).reduce(
      (s, row) => s + row.weight,
      0,
    );
    expect(weightsSum).toBeCloseTo(1.0, 6);
    const attributedSum = (t3.popularity?.dependencyBreakdown ?? []).reduce(
      (s, row) => s + row.attributedDownloads30d,
      0,
    );
    expect(t3.popularity?.coreDownloads30d).toBe(attributedSum);
    expect(t3.popularity?.coreDownloads30d ?? 0).toBeLessThan(
      NPM_DOWNLOADS_SNAPSHOT["@trpc/server"],
    );

    for (const devId of ["angular", "vitepress", "honox"]) {
      const spec = getFrameworkSpecById(devId)!;
      expect(spec.popularity?.generatorIsDevDep).toBe(true);
      expect(spec.popularity?.effectiveGeneratorDownloads30d).toBe(
        Math.round((spec.popularity?.generatorDownloads30d ?? 0) / DEV_DEP_CLI_DISCOUNT),
      );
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

describe("web URL path routing and hash codec", () => {
  it("parses and builds all 6 application routes with query params and hash", () => {
    expect(parseAppUrl("/", "", "#probe")).toEqual({
      page: "overview",
      hash: "probe",
    });
    expect(buildAppUrl({ page: "overview", hash: "releases" })).toBe(
      "/#releases",
    );

    const evalsRoute = parseAppUrl(
      "/evals/",
      "?run=eval-123&sort=avgCostPer1M",
      "#telemetry/edge-rate-ledger",
    );
    expect(evalsRoute).toEqual({
      page: "evals",
      runId: "eval-123",
      sort: "avgCostPer1M",
      hash: "telemetry/edge-rate-ledger",
    });
    expect(buildAppUrl(evalsRoute)).toBe(
      "/evals?run=eval-123&sort=avgCostPer1M#telemetry/edge-rate-ledger",
    );

    const taskRoute = parseAppUrl(
      "/evals/tasks/edge-rate-ledger",
      "?run=eval-123",
      "#prompt",
    );
    expect(taskRoute).toEqual({
      page: "eval-task",
      taskId: "edge-rate-ledger",
      runId: "eval-123",
      hash: "prompt",
    });
    expect(buildAppUrl(taskRoute)).toBe(
      "/evals/tasks/edge-rate-ledger?run=eval-123#prompt",
    );

    const migRoute = parseAppUrl(
      "/migrations",
      "?run=mig-1&tier=T2&sort=generator",
      "",
    );
    expect(migRoute).toEqual({
      page: "migrations",
      runId: "mig-1",
      tier: "T2",
      sort: "generator",
      hash: "",
    });
    expect(buildAppUrl(migRoute)).toBe("/migrations?run=mig-1&tier=T2&sort=generator");

    const diffRoute = parseAppUrl(
      "/migrations",
      "?run=mig-2&base=mig-1",
      "#diff",
    );
    expect(diffRoute).toEqual({
      page: "migrations",
      runId: "mig-2",
      base: "mig-1",
      hash: "diff",
    });
    expect(buildAppUrl(diffRoute)).toBe("/migrations?run=mig-2&base=mig-1#diff");

    const fwRoute = parseAppUrl(
      "/migrations/my%20fw/",
      "?run=mig-1",
      "#stage/build",
    );
    expect(fwRoute).toEqual({
      page: "migration-framework",
      frameworkId: "my fw",
      runId: "mig-1",
      hash: "stage/build",
    });
    expect(buildAppUrl(fwRoute)).toBe(
      "/migrations/my%20fw?run=mig-1#stage/build",
    );

    // Alias /migrations/runs/:runId/:frameworkId
    expect(
      parseAppUrl("/migrations/runs/mig-run-99/hugo", "", "#terminal/build"),
    ).toEqual({
      page: "migration-framework",
      frameworkId: "hugo",
      runId: "mig-run-99",
      hash: "terminal/build",
    });

    const launchRoute = parseAppUrl("/launch", "?run=mig-99", "#logs");
    expect(launchRoute).toEqual({
      page: "launch",
      runId: "mig-99",
      hash: "logs",
    });
    expect(buildAppUrl(launchRoute)).toBe("/launch?run=mig-99#logs");

    // Unknown paths fall back to overview
    expect(parseAppUrl("/unknown/nested/path", "", "#probe")).toEqual({
      page: "overview",
      hash: "probe",
    });
  });

  it("parses and builds MigrationFrameworkDetail hashes accurately", () => {
    expect(parseMigrationDetailHash("#terminal")).toEqual({
      tab: "terminal",
      stageFilter: "all",
      openStages: [],
      hasExplicitStages: false,
      scrollTargetId: "detail-tabs",
    });

    expect(parseMigrationDetailHash("#terminal/build")).toEqual({
      tab: "terminal",
      stageFilter: "build",
      openStages: [],
      hasExplicitStages: false,
      scrollTargetId: "detail-tabs",
    });

    expect(parseMigrationDetailHash("#container/attempt-2")).toEqual({
      tab: "container",
      stageFilter: "all",
      attempt: 2,
      openStages: [],
      hasExplicitStages: false,
      scrollTargetId: "detail-tabs",
    });

    expect(parseMigrationDetailHash("#stage/build")).toEqual({
      tab: "stages",
      stageFilter: "all",
      openStages: ["build"],
      hasExplicitStages: true,
      scrollTargetId: "stage-build",
    });

    expect(
      parseMigrationDetailHash("#stages/generate,bogus,migrate,build,build"),
    ).toEqual({
      tab: "stages",
      stageFilter: "all",
      openStages: ["generate", "migrate", "build"],
      hasExplicitStages: true,
      scrollTargetId: "stage-generate",
    });

    expect(parseMigrationDetailHash("#audit").tab).toBe("audit");
    expect(parseMigrationDetailHash("#artifacts/canonical")).toEqual({
      tab: "artifacts",
      stageFilter: "all",
      openStages: [],
      hasExplicitStages: false,
      artifactTarget: "canonical",
      scrollTargetId: "detail-tabs",
    });
    expect(parseMigrationDetailHash("#artifacts/attempt-1")).toEqual({
      tab: "artifacts",
      stageFilter: "all",
      openStages: [],
      hasExplicitStages: false,
      artifactTarget: 1,
      scrollTargetId: "detail-tabs",
    });

    expect(
      buildMigrationDetailHash({ tab: "terminal", stageFilter: "migrate" }),
    ).toBe("terminal/migrate");
    expect(buildMigrationDetailHash({ tab: "container", attempt: 2 })).toBe(
      "container/attempt-2",
    );
    expect(buildMigrationDetailHash({ tab: "stages", openStages: [] })).toBe(
      "stages",
    );
    expect(
      buildMigrationDetailHash({ tab: "stages", openStages: ["build"] }),
    ).toBe("stage/build");
    expect(
      buildMigrationDetailHash({
        tab: "stages",
        openStages: ["generate", "migrate", "build"],
      }),
    ).toBe("stages/generate,migrate,build");
    expect(
      buildMigrationDetailHash({ tab: "artifacts", artifactTarget: "canonical" }),
    ).toBe("artifacts/canonical");
    expect(
      buildMigrationDetailHash({ tab: "artifacts", artifactTarget: 2 }),
    ).toBe("artifacts/attempt-2");
  });

  it("parses EvalTaskDetail and AgentLeaderboard hashes", () => {
    expect(parseEvalTaskHash("#prompt")).toEqual({
      expandPrompt: true,
      sectionId: "prompt",
    });
    expect(parseEvalTaskHash("#architecture")).toEqual({
      expandPrompt: false,
      sectionId: "architecture",
    });
    expect(parseEvalTaskHash("")).toEqual({
      expandPrompt: false,
      sectionId: null,
    });

    expect(parseEvalsHash("#methodology")).toEqual({
      expandMethodology: true,
      sectionId: "methodology",
    });
    expect(parseEvalsHash("#telemetry/edge-rate-ledger")).toEqual({
      expandMethodology: false,
      telemetryTaskId: "edge-rate-ledger",
      sectionId: "telemetry",
    });
  });
});

describe("@flare-bench/core migration scoring, trend series, & release diffing", () => {
  const mkLite = (
    frameworkId: string,
    status: MigrationResultLite["status"],
    opts: {
      failedStage?: MigrationResultLite["failedStage"];
      generatorVersion?: string | null;
      cfVersion?: string;
    } = {},
  ): MigrationResultLite => ({
    frameworkId,
    frameworkName: frameworkId,
    status,
    failedStage: opts.failedStage ?? (status === "pass" ? null : "migrate"),
    failureClass: status === "pass" ? "none" : "framework_unsupported",
    generatorVersion: opts.generatorVersion ?? "1.0.0",
    frameworkVersion: `${frameworkId}@1.0.0`,
    cfVersion: opts.cfVersion ?? "1.0.0-rc.9",
    bundleGzipBytes: status === "pass" ? 20_000 : 0,
    startupMs: status === "pass" ? 10 : 0,
    smokeTtfbMs: status === "pass" ? 15 : 0,
  });

  const mkRun = (
    id: string,
    cfVersion: string,
    startedAt: string,
    results: MigrationResultLite[],
    totalFrameworks?: number,
  ): MigrationRunWithLiteResults => ({
    id,
    cfVersion,
    status: "completed",
    totalFrameworks: totalFrameworks ?? results.length,
    passed: results.filter((r) => r.status === "pass").length,
    partial: results.filter((r) => r.status === "partial").length,
    failed: results.filter((r) => r.status === "fail").length,
    triggeredBy: `cf-release:${cfVersion}`,
    startedAt,
    results,
  });

  it("computes constant-denominator popularity-weighted score with 0.5 partial credit", () => {
    const t1Only = computeMigrationRunScore([mkLite("vite-react", "pass")]);
    const t5Only = computeMigrationRunScore([mkLite("honox", "pass")]);
    const t1Partial = computeMigrationRunScore([
      mkLite("vite-react", "partial", { failedStage: "smoke_test" }),
    ]);

    expect(t1Only.weightedScore).toBeGreaterThan(t5Only.weightedScore);
    expect(t1Partial.weightedScore).toBeCloseTo(t1Only.weightedScore / 2, 0);
    expect(t1Only.stageDepthScore).toBeCloseTo(t1Only.weightedScore, 1);

    const buildOnly = computeMigrationRunScore([
      mkLite("sveltekit", "fail", { failedStage: "build" }),
    ]);
    expect(buildOnly.weightedScore).toBe(0);
    expect(buildOnly.stageDepthScore).toBeGreaterThan(0);
  });

  it("diffs two runs classifying improved, regressed, stage shifts, and generator bumps", () => {
    const base = mkRun("mig-1", "1.0.0-rc.9", "2026-12-08T10:00:00Z", [
      mkLite("tanstack-start", "fail", { failedStage: "migrate", generatorVersion: "0.72.0", cfVersion: "1.0.0-rc.9" }),
      mkLite("nextjs", "pass", { generatorVersion: "15.0.0", cfVersion: "1.0.0-rc.9" }),
      mkLite("sveltekit", "fail", { failedStage: "migrate", generatorVersion: "2.1.0", cfVersion: "1.0.0-rc.9" }),
      mkLite("qwik", "fail", { failedStage: "build", generatorVersion: "1.10.0", cfVersion: "1.0.0-rc.9" }),
      mkLite("astro", "pass", { generatorVersion: "5.0.0", cfVersion: "1.0.0-rc.9" }),
    ]);
    const head = mkRun("mig-2", "1.0.0", "2026-12-09T10:00:00Z", [
      mkLite("tanstack-start", "pass", { generatorVersion: "0.72.1", cfVersion: "1.0.0" }),
      mkLite("nextjs", "fail", { failedStage: "build", generatorVersion: "15.0.0", cfVersion: "1.0.0" }),
      mkLite("sveltekit", "fail", { failedStage: "deploy_dry_run", generatorVersion: "2.1.0", cfVersion: "1.0.0" }),
      mkLite("qwik", "fail", { failedStage: "generate", generatorVersion: "1.10.0", cfVersion: "1.0.0" }),
      mkLite("astro", "pass", { generatorVersion: "5.1.0", cfVersion: "1.0.0" }),
    ]);

    const diff = diffMigrationRuns(base, head);
    expect(diff.cfVersionChanged).toBe(true);
    expect(diff.improvedCount).toBe(1);
    expect(diff.regressedCount).toBe(1);
    expect(diff.stageImprovedCount).toBe(1);
    expect(diff.stageRegressedCount).toBe(1);
    expect(diff.generatorChangedCount).toBe(2);
    expect(diff.functionalDelta).toBe(0);

    const byId = new Map(diff.deltas.map((d) => [d.frameworkId, d]));
    expect(byId.get("tanstack-start")?.change).toBe("improved");
    expect(byId.get("tanstack-start")?.generatorVersionChanged).toBe(true);
    expect(byId.get("nextjs")?.change).toBe("regressed");
    expect(byId.get("sveltekit")?.change).toBe("stage_improved");
    expect(byId.get("qwik")?.change).toBe("stage_regressed");
    expect(byId.get("astro")?.change).toBe("unchanged");
    expect(byId.get("astro")?.generatorVersionChanged).toBe(true);
  });

  it("builds chronological trend series and picks prior distinct cfVersion as latestDiff base", () => {
    const fullIds14 = FRAMEWORK_SPECS.slice(0, 14).map((f) => f.id);
    const fullIds28 = FRAMEWORK_SPECS.map((f) => f.id);

    const rc9Run = mkRun(
      "mig-rc9",
      "1.0.0-rc.9",
      "2026-12-08T10:00:00Z",
      fullIds14.map((id, idx) => mkLite(id, idx < 10 ? "pass" : "fail", { cfVersion: "1.0.0-rc.9" })),
      14,
    );
    const tinySubset = mkRun(
      "mig-tiny",
      "1.0.0-rc.9",
      "2026-12-08T12:00:00Z",
      [mkLite("vite-react", "pass", { cfVersion: "1.0.0-rc.9" })],
      1,
    );
    const v1RunA = mkRun(
      "mig-v1-a",
      "1.0.0",
      "2026-12-09T04:00:00Z",
      fullIds28.map((id, idx) => mkLite(id, idx < 14 ? "pass" : "fail", { cfVersion: "1.0.0" })),
      28,
    );
    const v1RunB = mkRun(
      "mig-v1-b",
      "1.0.0",
      "2026-12-10T04:00:00Z",
      fullIds28.map((id, idx) => mkLite(id, idx < 15 ? "pass" : "fail", { cfVersion: "1.0.0" })),
      28,
    );

    // Pass unsorted to verify chronological ordering
    const history = buildMigrationTrendSeries([v1RunB, tinySubset, v1RunA, rc9Run]);
    expect(history.catalogSize).toBe(28);
    expect(history.points.map((p) => p.runId)).toEqual([
      "mig-rc9",
      "mig-tiny",
      "mig-v1-a",
      "mig-v1-b",
    ]);
    expect(history.points[1].isFullMatrix).toBe(false);
    expect(history.points[1].scoreDeltaFromPrev).toBeNull();
    expect(history.points[2].isFullMatrix).toBe(true);
    expect(history.points[2].functionalCount).toBe(14);
    expect(history.points[3].functionalDeltaFromPrev).toBe(1);

    // latestDiff for mig-v1-b (1.0.0) should prefer mig-rc9 (distinct cfVersion) over mig-v1-a
    expect(history.latestDiff?.headRun.id).toBe("mig-v1-b");
    expect(history.latestDiff?.baseRun.id).toBe("mig-rc9");
    expect(history.latestDiff?.cfVersionChanged).toBe(true);
  });

  it("prioritizes explicit cfBin and FLARE_BENCH_CF_BIN over workspace node_modules/.bin/cf", () => {
    expect(resolveCfBin("/tmp/custom-cf/bin/cf")).toBe("/tmp/custom-cf/bin/cf");
    const prevEnv = process.env.FLARE_BENCH_CF_BIN;
    try {
      process.env.FLARE_BENCH_CF_BIN = "/tmp/env-cf/bin/cf";
      expect(resolveCfBin()).toBe("/tmp/env-cf/bin/cf");
    } finally {
      if (prevEnv === undefined) delete process.env.FLARE_BENCH_CF_BIN;
      else process.env.FLARE_BENCH_CF_BIN = prevEnv;
    }
  });
});
