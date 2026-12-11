import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  baseTasks,
  EVAL_TASKS,
  FRAMEWORK_SPECS,
  buildMigrationTrendSeries,
  diffMigrationRuns,
  selectComparisonBaseRun,
  type AgentProvider,
  type EvalRunSummary,
  type MigrationResultLite,
  type MigrationRunSummary,
} from "@flare-bench/core";
import {
  getEvalRunDetail,
  getLatestMigrationMatrix,
  getLeaderboard,
  getMigrationRunDetail,
  ingestEvalRun,
  ingestMigrationRun,
  listCfReleases,
  listEvalRuns,
  listMigrationRuns,
  listMigrationRunsSlim,
} from "./db.ts";
import { BenchmarkRunnerDO } from "./container-do.ts";
import { runDynamicWorkerProbe } from "./dynamic-probe.ts";
import type { Env } from "./env.ts";
import { checkForCfRelease } from "./release-watch.ts";
import { getRankedFrameworksWithPopularity } from "./npm-popularity.ts";
import { EvalRunWorkflow, MigrationMatrixWorkflow } from "./workflows.ts";

export { BenchmarkRunnerDO, EvalRunWorkflow, MigrationMatrixWorkflow };

const app = new Hono<{ Bindings: Env }>();

app.use("/api/*", cors());

app.get("/api/health", async (c) => {
  let lastSeenCfVersion = await c.env.BENCH_CACHE.get("cf:release:latest");
  if (!lastSeenCfVersion) {
    const recentReleases = await listCfReleases(c.env.BENCH_DB, 1);
    lastSeenCfVersion = recentReleases[0]?.version ?? null;
  }
  return c.json({
    ok: true,
    env: c.env.BENCH_ENV || "production",
    timestamp: new Date().toISOString(),
    cfTargetVersion: lastSeenCfVersion ?? "latest",
    lastSeenCfVersion,
    releaseWatchSchedule: "*/15 * * * *",
    dailySweepSchedule: "0 4 * * *",
    minRetryFailedCount: 1,
    alertWebhookConfigured: Boolean(c.env.ALERT_WEBHOOK_URL),
    releaseWebhookSecured: Boolean(c.env.RELEASE_WEBHOOK_SECRET),
  });
});

app.get("/api/tasks", (c) => {
  return c.json({ tasks: EVAL_TASKS });
});

app.get("/api/frameworks", async (c) => {
  const payload = await getRankedFrameworksWithPopularity(c.env);
  return c.json(payload);
});

app.post("/api/frameworks/refresh-popularity", async (c) => {
  const payload = await getRankedFrameworksWithPopularity(c.env, {
    forceRefresh: true,
  });
  return c.json(payload);
});

app.get("/api/leaderboard", async (c) => {
  const cacheKey = "leaderboard:v1";
  const cached = await c.env.BENCH_CACHE.get(cacheKey, "json");
  if (cached) {
    return c.json(cached);
  }
  const leaderboard = await getLeaderboard(c.env.BENCH_DB);
  const payload = { leaderboard, cachedAt: new Date().toISOString() };
  await c.env.BENCH_CACHE.put(cacheKey, JSON.stringify(payload), {
    expirationTtl: 60,
  });
  return c.json(payload);
});

app.get("/api/eval/runs", async (c) => {
  const runs = await listEvalRuns(c.env.BENCH_DB, 30);
  return c.json({ runs });
});

app.get("/api/eval/runs/:id", async (c) => {
  const run = await getEvalRunDetail(c.env.BENCH_DB, c.req.param("id"));
  if (!run) return c.json({ error: "Eval run not found" }, 404);
  return c.json({ run });
});

app.post("/api/eval/runs", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    model?: string;
    provider?: AgentProvider;
    agentMode?: string;
    taskIds?: string[];
    cliCommand?: string;
    retryFailedCount?: number;
  };
  const runId = `eval-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  const taskIds =
    Array.isArray(body.taskIds) && body.taskIds.length > 0
      ? body.taskIds
      : baseTasks().map((t) => t.id);
  const provider = body.provider ?? "reference";
  const model = body.model ?? (provider === "reference" ? "cloudflare-reference-v1" : "unknown");
  const agentMode = body.agentMode ?? provider;
  const retryFailedCount = Math.max(1, body.retryFailedCount ?? 1);

  const instance = await c.env.EVAL_WORKFLOW.create({
    id: runId,
    params: {
      runId,
      model,
      provider,
      agentMode,
      taskIds,
      cliCommand: body.cliCommand,
      retryFailedCount,
    },
  });

  return c.json(
    {
      runId,
      workflowInstanceId: instance.id,
      status: "queued",
      taskIds,
      retryFailedCount,
    },
    202,
  );
});

app.post("/api/eval/runs/ingest", async (c) => {
  const summary = (await c.req.json()) as EvalRunSummary;
  if (!summary?.id || !summary.model) {
    return c.json({ error: "Invalid EvalRunSummary payload" }, 400);
  }
  const resultsWithArtifacts = [];
  for (const res of summary.results ?? []) {
    const artifactKey = res.artifactKey ?? `eval/${summary.id}/${res.taskId}.json`;
    await c.env.BENCH_ARTIFACTS.put(artifactKey, JSON.stringify(res, null, 2), {
      httpMetadata: { contentType: "application/json" },
    });
    resultsWithArtifacts.push({ ...res, runId: summary.id, artifactKey });
  }
  await ingestEvalRun(c.env.BENCH_DB, {
    ...summary,
    results: resultsWithArtifacts,
  });
  await c.env.BENCH_CACHE.delete("leaderboard:v1");
  return c.json({ ok: true, runId: summary.id }, 201);
});

app.get("/api/migrate/runs", async (c) => {
  const runs = await listMigrationRuns(c.env.BENCH_DB, 30);
  return c.json({ runs });
});

app.get("/api/migrate/runs/latest", async (c) => {
  const cacheKey = "migration:latest:v1";
  const cached = await c.env.BENCH_CACHE.get(cacheKey, "json");
  if (cached) {
    return c.json(cached);
  }
  const run = await getLatestMigrationMatrix(c.env.BENCH_DB);
  const payload = { run };
  if (run) {
    await c.env.BENCH_CACHE.put(cacheKey, JSON.stringify(payload), {
      expirationTtl: 60,
    });
  }
  return c.json(payload);
});

app.get("/api/migrate/history", async (c) => {
  const rawLimit = Number.parseInt(c.req.query("limit") ?? "40", 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(50, rawLimit))
    : 40;
  const cacheKey = "migration:history:v1";

  if (limit === 40 && c.env.BENCH_ENV !== "test") {
    const cached = await c.env.BENCH_CACHE.get(cacheKey, "json");
    if (cached) {
      return c.json(cached);
    }
  }

  const [{ frameworks }, runs] = await Promise.all([
    getRankedFrameworksWithPopularity(c.env),
    listMigrationRunsSlim(c.env.BENCH_DB, limit),
  ]);
  const payload = buildMigrationTrendSeries(runs, frameworks);

  if (limit === 40 && c.env.BENCH_ENV !== "test") {
    await c.env.BENCH_CACHE.put(cacheKey, JSON.stringify(payload), {
      expirationTtl: 60,
    });
  }

  return c.json(payload);
});

app.get("/api/migrate/diff", async (c) => {
  const baseParam = c.req.query("base")?.trim() || undefined;
  const headParam = c.req.query("head")?.trim() || undefined;
  const { frameworks } = await getRankedFrameworksWithPopularity(c.env);

  if (baseParam && headParam) {
    const [baseRun, headRun] = await Promise.all([
      getMigrationRunDetail(c.env.BENCH_DB, baseParam),
      getMigrationRunDetail(c.env.BENCH_DB, headParam),
    ]);
    if (!baseRun) {
      return c.json({ error: `Base run not found: ${baseParam}` }, 404);
    }
    if (!headRun) {
      return c.json({ error: `Head run not found: ${headParam}` }, 404);
    }
    return c.json({
      diff: diffMigrationRuns(baseRun, headRun, frameworks),
      baseRunId: baseRun.id,
      headRunId: headRun.id,
    });
  }

  const runs = await listMigrationRunsSlim(c.env.BENCH_DB, 40);
  const fullThreshold = Math.min(10, Math.ceil(frameworks.length * 0.5));

  type RunLike = Omit<MigrationRunSummary, "results"> & {
    results?: readonly MigrationResultLite[];
  };
  let headRun: RunLike | null = headParam
    ? runs.find((r) => r.id === headParam) ?? null
    : runs.find((r) => r.totalFrameworks >= fullThreshold) ?? runs[0] ?? null;

  if (!headRun && headParam) {
    headRun = await getMigrationRunDetail(c.env.BENCH_DB, headParam);
    if (!headRun) {
      return c.json({ error: `Head run not found: ${headParam}` }, 404);
    }
  }

  let baseRun: RunLike | null = baseParam
    ? runs.find((r) => r.id === baseParam) ?? null
    : headRun
      ? selectComparisonBaseRun(runs, headRun, frameworks.length)
      : null;

  if (!baseRun && baseParam) {
    baseRun = await getMigrationRunDetail(c.env.BENCH_DB, baseParam);
    if (!baseRun) {
      return c.json({ error: `Base run not found: ${baseParam}` }, 404);
    }
  }

  if (!headRun || !baseRun) {
    return c.json({
      diff: null,
      baseRunId: baseRun?.id ?? null,
      headRunId: headRun?.id ?? null,
    });
  }

  return c.json({
    diff: diffMigrationRuns(baseRun, headRun, frameworks),
    baseRunId: baseRun.id,
    headRunId: headRun.id,
  });
});

app.get("/api/migrate/runs/:id", async (c) => {
  const run = await getMigrationRunDetail(c.env.BENCH_DB, c.req.param("id"));
  if (!run) return c.json({ error: "Migration run not found" }, 404);
  return c.json({ run });
});

app.get("/api/migrate/runs/:runId/frameworks/:fwId/logs", async (c) => {
  const runId = c.req.param("runId");
  const fwId = c.req.param("fwId");
  const run = await getMigrationRunDetail(c.env.BENCH_DB, runId);
  if (!run) {
    return c.json({ error: "Migration run not found" }, 404);
  }

  const fwResult = run.results?.find((r) => r.frameworkId === fwId);
  const totalAttempts = Math.min(5, Math.max(1, fwResult?.attempts ?? 1));
  const canonicalKey = fwResult?.artifactKey ?? `migrate/${runId}/${fwId}.json`;
  const canonicalHead = await c.env.BENCH_ARTIFACTS.head(canonicalKey).catch(() => null);

  const attemptNumbers = Array.from({ length: totalAttempts }, (_, i) => i + 1);
  const attempts = await Promise.all(
    attemptNumbers.map(async (attempt) => {
      const doName = attempt === 1 ? `${runId}-${fwId}` : `${runId}-${fwId}-attempt-${attempt}`;
      const stub = c.env.RUNNER_DO.get(c.env.RUNNER_DO.idFromName(doName));
      const attemptArtifactKey = `migrate/${runId}/${fwId}.attempt-${attempt}.json`;

      const readLogs = async () => {
        try {
          return await stub.getLogs(0);
        } catch {
          return [];
        }
      };

      const [logs, headObj] = await Promise.all([
        readLogs(),
        c.env.BENCH_ARTIFACTS.head(attemptArtifactKey).catch(() => null),
      ]);

      return {
        attempt,
        doName,
        logs,
        artifactKey: headObj ? attemptArtifactKey : null,
      };
    }),
  );

  return c.json({
    runId,
    frameworkId: fwId,
    totalAttempts,
    canonicalArtifactKey: canonicalHead ? canonicalKey : null,
    attempts,
  });
});

app.post("/api/migrate/runs", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    frameworkIds?: string[];
    triggeredBy?: string;
    refreshCfLatest?: boolean;
    retryFailedCount?: number;
    targetCfVersion?: string;
  };
  const runId = `mig-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  const frameworkIds =
    Array.isArray(body.frameworkIds) && body.frameworkIds.length > 0
      ? body.frameworkIds
      : FRAMEWORK_SPECS.map((f) => f.id);
  const retryFailedCount = Math.max(1, body.retryFailedCount ?? 1);

  const instance = await c.env.MIGRATION_WORKFLOW.create({
    id: runId,
    params: {
      runId,
      frameworkIds,
      triggeredBy: body.triggeredBy ?? "dashboard",
      refreshCfLatest: body.refreshCfLatest ?? true,
      retryFailedCount,
      targetCfVersion: body.targetCfVersion,
    },
  });

  return c.json(
    {
      runId,
      workflowInstanceId: instance.id,
      status: "queued",
      frameworkIds,
      retryFailedCount,
    },
    202,
  );
});

app.post("/api/migrate/runs/ingest", async (c) => {
  const summary = (await c.req.json()) as MigrationRunSummary;
  if (!summary?.id || !summary.cfVersion) {
    return c.json({ error: "Invalid MigrationRunSummary payload" }, 400);
  }
  const enriched = [];
  for (const res of summary.results ?? []) {
    const artifactKey = res.artifactKey ?? `migrate/${summary.id}/${res.frameworkId}.json`;
    await c.env.BENCH_ARTIFACTS.put(artifactKey, JSON.stringify(res, null, 2), {
      httpMetadata: { contentType: "application/json" },
    });
    enriched.push({ ...res, runId: summary.id, artifactKey });
  }
  await ingestMigrationRun(c.env.BENCH_DB, {
    ...summary,
    results: enriched,
  });
  await Promise.all([
    c.env.BENCH_CACHE.delete("migration:latest:v1"),
    c.env.BENCH_CACHE.delete("migration:history:v1"),
  ]);
  return c.json({ ok: true, runId: summary.id }, 201);
});

app.get("/api/artifacts/*", async (c) => {
  const prefix = "/api/artifacts/";
  const key = decodeURIComponent(new URL(c.req.url).pathname.slice(prefix.length));
  if (!key) return c.json({ error: "Missing artifact key" }, 400);
  const obj = await c.env.BENCH_ARTIFACTS.get(key);
  if (!obj) return c.json({ error: "Artifact not found" }, 404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return new Response(obj.body, { headers });
});

app.get("/api/ws/:runId", async (c) => {
  const runId = c.req.param("runId");
  const stub = c.env.RUNNER_DO.get(c.env.RUNNER_DO.idFromName(runId));
  const targetUrl = new URL(c.req.url);
  targetUrl.searchParams.set("runId", runId);
  return stub.fetch(new Request(targetUrl.toString(), c.req.raw));
});

app.get("/api/runs/:runId/logs", async (c) => {
  const runId = c.req.param("runId");
  const afterSeq = Number(c.req.query("afterSeq") ?? "0");
  const stub = c.env.RUNNER_DO.get(c.env.RUNNER_DO.idFromName(runId));
  const logs = await stub.getLogs(Number.isFinite(afterSeq) ? afterSeq : 0);
  return c.json({ logs });
});

app.get("/api/releases", async (c) => {
  const [releases, lastSeenVersion] = await Promise.all([
    listCfReleases(c.env.BENCH_DB, 30),
    c.env.BENCH_CACHE.get("cf:release:latest"),
  ]);
  return c.json({ releases, lastSeenVersion });
});

app.post("/api/releases/check", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    distTag?: string;
    force?: boolean;
    dryRun?: boolean;
    seedOnly?: boolean;
    retryFailedCount?: number;
    frameworkIds?: string[];
  };
  const result = await checkForCfRelease(c.env, {
    source: "manual-check",
    distTag: body.distTag,
    force: body.force,
    dryRun: body.dryRun,
    seedOnly: body.seedOnly,
    retryFailedCount: body.retryFailedCount,
    frameworkIds: body.frameworkIds,
  });
  return c.json(result, result.triggered ? 202 : 200);
});

app.post("/api/hooks/cf-release", async (c) => {
  const expectedSecret = c.env.RELEASE_WEBHOOK_SECRET;
  if (expectedSecret) {
    const authHeader = c.req.header("authorization") ?? "";
    const bearerToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const altHeader = c.req.header("x-flare-bench-secret") ?? "";
    if (bearerToken !== expectedSecret && altHeader !== expectedSecret) {
      return c.json({ error: "Unauthorized webhook signature" }, 401);
    }
  }

  const body = (await c.req.json().catch(() => ({}))) as {
    version?: string;
    distTag?: string;
    force?: boolean;
    dryRun?: boolean;
    seedOnly?: boolean;
    frameworkIds?: string[];
    retryFailedCount?: number;
  };

  const result = await checkForCfRelease(c.env, {
    source: "webhook",
    explicitVersion: body.version,
    distTag: body.distTag,
    force: body.force,
    dryRun: body.dryRun,
    seedOnly: body.seedOnly,
    frameworkIds: body.frameworkIds,
    retryFailedCount: body.retryFailedCount,
  });
  return c.json(result, result.triggered ? 202 : 200);
});

app.post("/api/dynamic-probe", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    code?: string;
    iterations?: number;
  };
  const result = await runDynamicWorkerProbe(c.env, body);
  return c.json(result);
});

app.all("*", async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.json({ error: "Not found" }, 404);
});

export default {
  fetch: app.fetch,
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    if (controller.cron === "0 4 * * *") {
      const runId = `mig-cron-${Date.now()}`;
      ctx.waitUntil(
        Promise.all([
          getRankedFrameworksWithPopularity(env, { forceRefresh: true }).catch(
            () => undefined,
          ),
          env.MIGRATION_WORKFLOW.create({
            id: runId,
            params: {
              runId,
              frameworkIds: FRAMEWORK_SPECS.map((f) => f.id),
              triggeredBy: "cron-daily",
              refreshCfLatest: true,
              retryFailedCount: 1,
            },
          }),
        ]),
      );
      return;
    }

    ctx.waitUntil(
      checkForCfRelease(env, {
        source: "cron-release-watch",
        retryFailedCount: 1,
      }),
    );
  },
} satisfies ExportedHandler<Env>;
