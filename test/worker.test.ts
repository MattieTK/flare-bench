import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { EvalRunSummary, MigrationRunSummary } from "@flare-bench/core";

describe("flare-bench Cloudflare Worker integration", () => {
  it("serves health, tasks catalog, and 28-framework migration catalog", async () => {
    const healthRes = await exports.default.fetch("https://flare-bench.test/api/health");
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      cfTargetVersion: string;
      releaseWatchSchedule: string;
      minRetryFailedCount: number;
    };
    expect(health.ok).toBe(true);
    expect(health.releaseWatchSchedule).toBe("*/15 * * * *");
    expect(health.minRetryFailedCount).toBe(1);

    const tasksRes = await exports.default.fetch("https://flare-bench.test/api/tasks");
    const tasks = (await tasksRes.json()) as { tasks: Array<{ id: string }> };
    expect(tasks.tasks.length).toBe(11);

    const fwRes = await exports.default.fetch("https://flare-bench.test/api/frameworks");
    const fws = (await fwRes.json()) as {
      frameworks: Array<{
        id: string;
        popularity?: { npmRank: number | null; method: string };
      }>;
      popularityMeta?: { rankedCount: number; totalCount: number; source: string };
    };
    expect(fws.frameworks.length).toBe(28);
    expect(fws.frameworks[0].id).toBe("vite-react");
    expect(fws.frameworks[0].popularity?.npmRank).toBe(1);
    expect(fws.popularityMeta?.rankedCount).toBe(26);
    expect(fws.popularityMeta?.totalCount).toBe(28);
    const hugo = fws.frameworks.find((f) => f.id === "hugo");
    const fixture = fws.frameworks.find((f) => f.id === "wrangler-complex");
    expect(hugo?.popularity?.npmRank).toBeNull();
    expect(hugo?.popularity?.method).toBe("non-npm");
    expect(fixture?.popularity?.npmRank).toBeNull();
    expect(fixture?.popularity?.method).toBe("fixture");
  });

  it("ingests eval runs into D1 + R2, invalidates KV cache, and returns leaderboard", async () => {
    const summary: EvalRunSummary = {
      id: "eval-vitest-1",
      model: "claude-frontier-test",
      provider: "anthropic",
      agentMode: "anthropic",
      status: "completed",
      taskIds: ["edge-rate-ledger"],
      compositeScore: 91.5,
      avgCostPer1M: 1.42,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      results: [
        {
          id: "eval-vitest-1:edge-rate-ledger",
          runId: "eval-vitest-1",
          taskId: "edge-rate-ledger",
          status: "passed",
          score: {
            total: 91.5,
            correctness: 100,
            speed: 88,
            resourceEfficiency: 84,
            architecture: 90,
            grade: "A",
            gatedByCorrectness: false,
          },
          latency: {
            count: 200,
            errors: 0,
            p50Ms: 6,
            p90Ms: 14,
            p95Ms: 18,
            p99Ms: 24,
            maxMs: 32,
            meanMs: 7.5,
            rps: 280,
          },
          resources: {
            bundleRawBytes: 42000,
            bundleGzipBytes: 15000,
            assetBytes: 0,
            startupCpuMs: 18,
            startupWallMs: 22,
            cpuMsPerReq: 0.4,
            d1Queries: 6,
            d1RowsRead: 40,
            d1RowsWritten: 200,
            d1DbBytes: 16384,
            doRequests: 205,
            doSqliteRowsRead: 200,
            doSqliteRowsWritten: 200,
            doSqliteDbBytes: 24576,
            kvReads: 2,
            kvWrites: 1,
            r2ClassAOps: 1,
            r2ClassBOps: 1,
            r2StoredBytes: 4096,
            queueMessages: 5,
            workflowSteps: 0,
            originHits: 0,
            workloadOps: 200,
            estimatedCostPer1MOpsUsd: 1.42,
          },
          checks: [
            {
              id: "conc-no-overdraft",
              name: "80-way concurrent consume",
              category: "concurrency",
              passed: true,
              weight: 4,
              durationMs: 45,
            },
          ],
          evalDurationMs: 3500,
          createdAt: new Date().toISOString(),
        },
      ],
    };

    const ingestRes = await exports.default.fetch(
      "https://flare-bench.test/api/eval/runs/ingest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(summary),
      },
    );
    expect(ingestRes.status).toBe(201);

    const lbRes = await exports.default.fetch(
      "https://flare-bench.test/api/leaderboard",
    );
    const lb = (await lbRes.json()) as {
      leaderboard: Array<{ model: string; compositeScore: number }>;
    };
    expect(lb.leaderboard.some((r) => r.model === "claude-frontier-test")).toBe(
      true,
    );

    const artRes = await exports.default.fetch(
      "https://flare-bench.test/api/artifacts/eval/eval-vitest-1/edge-rate-ledger.json",
    );
    expect(artRes.status).toBe(200);
    const artJson = (await artRes.json()) as { taskId: string };
    expect(artJson.taskId).toBe("edge-rate-ledger");
  });

  it("ingests migration sweeps into D1 + R2 and serves latest matrix", async () => {
    const mig: MigrationRunSummary = {
      id: "mig-vitest-1",
      cfVersion: "1.0.0-rc.9",
      status: "completed",
      totalFrameworks: 1,
      passed: 1,
      partial: 0,
      failed: 0,
      triggeredBy: "vitest",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      results: [
        {
          id: "mig-vitest-1:tanstack-start",
          runId: "mig-vitest-1",
          frameworkId: "tanstack-start",
          frameworkName: "TanStack Start",
          category: "fullstack",
          migrationMode: "autoconfig",
          generatorVersion: "0.72.16",
          frameworkVersion: "@tanstack/react-start@1.x",
          cfVersion: "1.0.0-rc.9",
          status: "pass",
          failedStage: null,
          failureClass: "none",
          stages: [
            { stage: "generate", status: "pass", durationMs: 2000, summary: "ok" },
            { stage: "migrate", status: "pass", durationMs: 3000, summary: "ok" },
            { stage: "build", status: "pass", durationMs: 2500, summary: "ok" },
          ],
          transferAudit: {
            passed: true,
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
          bundleRawBytes: 85000,
          bundleGzipBytes: 24000,
          assetBytes: 12000,
          startupMs: 14,
          smokeTtfbMs: 11,
          gitDiffSummary: {
            added: ["cloudflare.config.ts"],
            modified: ["vite.config.ts"],
            deleted: [],
            totalFilesChanged: 2,
          },
          attempts: 2,
          retried: true,
          flakyRecovered: true,
          firstAttemptStatus: "fail",
          firstAttemptFailureClass: "runtime_smoke_failed",
          durationMs: 9000,
          createdAt: new Date().toISOString(),
        },
      ],
    };

    const res = await exports.default.fetch(
      "https://flare-bench.test/api/migrate/runs/ingest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(mig),
      },
    );
    expect(res.status).toBe(201);

    const latestRes = await exports.default.fetch(
      "https://flare-bench.test/api/migrate/runs/latest",
    );
    const latest = (await latestRes.json()) as { run: MigrationRunSummary | null };
    expect(latest.run?.id).toBe("mig-vitest-1");
    expect(latest.run?.results?.[0].frameworkId).toBe("tanstack-start");
    expect(latest.run?.results?.[0].attempts).toBe(2);
    expect(latest.run?.results?.[0].flakyRecovered).toBe(true);
    expect(latest.run?.results?.[0].firstAttemptFailureClass).toBe(
      "runtime_smoke_failed",
    );

    const fwLogsRes = await exports.default.fetch(
      "https://flare-bench.test/api/migrate/runs/mig-vitest-1/frameworks/tanstack-start/logs",
    );
    expect(fwLogsRes.status).toBe(200);
    const fwLogs = (await fwLogsRes.json()) as {
      runId: string;
      frameworkId: string;
      totalAttempts: number;
      canonicalArtifactKey: string | null;
      attempts: Array<{ attempt: number; doName: string; logs: unknown[] }>;
    };
    expect(fwLogs.runId).toBe("mig-vitest-1");
    expect(fwLogs.frameworkId).toBe("tanstack-start");
    expect(fwLogs.totalAttempts).toBe(2);
    expect(fwLogs.canonicalArtifactKey).toBe(
      "migrate/mig-vitest-1/tanstack-start.json",
    );
    expect(fwLogs.attempts).toHaveLength(2);
    expect(fwLogs.attempts[0].doName).toBe("mig-vitest-1-tanstack-start");
    expect(fwLogs.attempts[1].doName).toBe(
      "mig-vitest-1-tanstack-start-attempt-2",
    );
  });

  it("detects and deduplicates cf CLI releases via release hook and lists them", async () => {
    const firstRes = await exports.default.fetch(
      "https://flare-bench.test/api/hooks/cf-release",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "1.0.0-rc.99", dryRun: true }),
      },
    );
    expect(firstRes.status).toBe(200);
    const first = (await firstRes.json()) as {
      ok: boolean;
      currentVersion: string;
      isNewRelease: boolean;
      triggered: boolean;
    };
    expect(first.ok).toBe(true);
    expect(first.currentVersion).toBe("1.0.0-rc.99");
    expect(first.isNewRelease).toBe(true);
    expect(first.triggered).toBe(false);

    const dupRes = await exports.default.fetch(
      "https://flare-bench.test/api/hooks/cf-release",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "1.0.0-rc.99", dryRun: true }),
      },
    );
    expect(dupRes.status).toBe(200);
    const dup = (await dupRes.json()) as {
      isNewRelease: boolean;
      triggered: boolean;
      reason?: string;
    };
    expect(dup.isNewRelease).toBe(false);
    expect(dup.triggered).toBe(false);
    expect(dup.reason).toBe("already_recorded");

    const listRes = await exports.default.fetch("https://flare-bench.test/api/releases");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      releases: Array<{ version: string }>;
      lastSeenVersion: string | null;
    };
    expect(listBody.lastSeenVersion).toBe("1.0.0-rc.99");
    expect(listBody.releases.some((r) => r.version === "1.0.0-rc.99")).toBe(true);
  });

  it("executes an isolated Dynamic Worker probe via env.LOADER with egress blocked", async () => {
    const probeRes = await exports.default.fetch(
      "https://flare-bench.test/api/dynamic-probe",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ iterations: 5 }),
      },
    );
    expect(probeRes.status).toBe(200);
    const body = (await probeRes.json()) as {
      ok: boolean;
      egressBlocked: boolean;
      iterations: number;
      sampleResponse: { ok: boolean; checksum: number };
    };
    expect(body.ok).toBe(true);
    expect(body.egressBlocked).toBe(true);
    expect(body.iterations).toBe(5);
    expect(body.sampleResponse.ok).toBe(true);
  });

  it("computes migration trend history and release-to-release diffs across ingested runs", async () => {
    const baseRun: MigrationRunSummary = {
      id: "mig-hist-rc9",
      cfVersion: "1.0.0-rc.9",
      status: "completed",
      totalFrameworks: 2,
      passed: 1,
      partial: 0,
      failed: 1,
      triggeredBy: "cf-release:1.0.0-rc.9",
      startedAt: "2026-12-08T10:00:00.000Z",
      finishedAt: "2026-12-08T10:05:00.000Z",
      results: [
        {
          id: "mig-hist-rc9:vite-react",
          runId: "mig-hist-rc9",
          frameworkId: "vite-react",
          frameworkName: "Vite React TS",
          category: "frontend",
          migrationMode: "autoconfig",
          generatorVersion: "6.0.0",
          frameworkVersion: "react@19.0.0",
          cfVersion: "1.0.0-rc.9",
          status: "pass",
          failedStage: null,
          failureClass: "none",
          stages: [{ stage: "build", status: "pass", durationMs: 1000, summary: "ok" }],
          transferAudit: {
            passed: true,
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
          bundleRawBytes: 20000,
          bundleGzipBytes: 8000,
          assetBytes: 10000,
          startupMs: 5,
          smokeTtfbMs: 8,
          gitDiffSummary: { added: ["cloudflare.config.ts"], modified: [], deleted: [], totalFilesChanged: 1 },
          durationMs: 3000,
          createdAt: "2026-12-08T10:02:00.000Z",
        },
        {
          id: "mig-hist-rc9:sveltekit",
          runId: "mig-hist-rc9",
          frameworkId: "sveltekit",
          frameworkName: "SvelteKit",
          category: "fullstack",
          migrationMode: "autoconfig",
          generatorVersion: "2.1.0",
          frameworkVersion: "@sveltejs/kit@2.x",
          cfVersion: "1.0.0-rc.9",
          status: "fail",
          failedStage: "migrate",
          failureClass: "framework_unsupported",
          stages: [{ stage: "migrate", status: "fail", durationMs: 500, summary: "unsupported" }],
          transferAudit: {
            passed: false,
            requiredPassed: 0,
            requiredTotal: 2,
            recommendedPassed: 0,
            recommendedTotal: 5,
            hasCloudflareConfig: false,
            hasBuildOutput: false,
            hasExpectedAdapter: false,
            hasModuleType: true,
            hasUnresolvedTodos: false,
            todoItems: [],
            conflictingAdapters: [],
            checks: [],
          },
          bundleRawBytes: 0,
          bundleGzipBytes: 0,
          assetBytes: 0,
          startupMs: 0,
          smokeTtfbMs: 0,
          gitDiffSummary: { added: [], modified: [], deleted: [], totalFilesChanged: 0 },
          durationMs: 1200,
          createdAt: "2026-12-08T10:03:00.000Z",
        },
      ],
    };

    const headRun: MigrationRunSummary = {
      ...baseRun,
      id: "mig-hist-100",
      cfVersion: "1.0.0",
      passed: 2,
      failed: 0,
      triggeredBy: "cf-release:1.0.0",
      startedAt: "2026-12-09T10:00:00.000Z",
      finishedAt: "2026-12-09T10:05:00.000Z",
      results: baseRun.results!.map((r) => ({
        ...r,
        id: `mig-hist-100:${r.frameworkId}`,
        runId: "mig-hist-100",
        cfVersion: "1.0.0",
        status: "pass",
        failedStage: null,
        failureClass: "none",
      })),
    };

    for (const payload of [baseRun, headRun]) {
      const ingest = await exports.default.fetch(
        "https://flare-bench.test/api/migrate/runs/ingest",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      expect(ingest.status).toBe(201);
    }

    const histRes = await exports.default.fetch(
      "https://flare-bench.test/api/migrate/history",
    );
    expect(histRes.status).toBe(200);
    const hist = (await histRes.json()) as {
      catalogSize: number;
      points: Array<{
        runId: string;
        cfVersion: string;
        weightedScore: number;
        functionalCount: number;
      }>;
    };
    expect(hist.catalogSize).toBe(28);
    const rc9Idx = hist.points.findIndex((p) => p.runId === "mig-hist-rc9");
    const v1Idx = hist.points.findIndex((p) => p.runId === "mig-hist-100");
    expect(rc9Idx).toBeGreaterThanOrEqual(0);
    expect(v1Idx).toBeGreaterThan(rc9Idx);
    expect(hist.points[rc9Idx].functionalCount).toBe(1);
    expect(hist.points[v1Idx].functionalCount).toBe(2);
    expect(hist.points[v1Idx].weightedScore).toBeGreaterThan(
      hist.points[rc9Idx].weightedScore,
    );

    const diffRes = await exports.default.fetch(
      "https://flare-bench.test/api/migrate/diff?base=mig-hist-rc9&head=mig-hist-100",
    );
    expect(diffRes.status).toBe(200);
    const diffBody = (await diffRes.json()) as {
      diff: {
        cfVersionChanged: boolean;
        improvedCount: number;
        functionalDelta: number;
        scoreDelta: number;
        deltas: Array<{ frameworkId: string; change: string }>;
      };
    };
    expect(diffBody.diff.cfVersionChanged).toBe(true);
    expect(diffBody.diff.improvedCount).toBe(1);
    expect(diffBody.diff.functionalDelta).toBe(1);
    expect(diffBody.diff.scoreDelta).toBeGreaterThan(0);
    const sk = diffBody.diff.deltas.find((d) => d.frameworkId === "sveltekit");
    expect(sk?.change).toBe("improved");
  });
});
