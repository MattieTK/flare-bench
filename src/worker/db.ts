import type {
  AgentProvider,
  CfReleaseRecord,
  CheckResult,
  EvalRunSummary,
  EvalTaskResult,
  FrontierScoreBreakdown,
  LatencyHistogram,
  LeaderboardRow,
  MigrationFrameworkResult,
  MigrationResultLite,
  MigrationRunSummary,
  MigrationRunWithLiteResults,
  ResourceMetrics,
} from "@flare-bench/core";

let schemaInitPromise: Promise<void> | null = null;

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS eval_runs (
    id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    provider TEXT NOT NULL,
    agent_mode TEXT NOT NULL,
    status TEXT NOT NULL,
    task_ids_json TEXT NOT NULL,
    composite_score REAL NOT NULL DEFAULT 0,
    avg_cost_per_1m REAL NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    metadata_json TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS eval_task_results (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    status TEXT NOT NULL,
    frontier_score REAL NOT NULL DEFAULT 0,
    correctness_score REAL NOT NULL DEFAULT 0,
    speed_score REAL NOT NULL DEFAULT 0,
    resource_score REAL NOT NULL DEFAULT 0,
    architecture_score REAL NOT NULL DEFAULT 0,
    latency_p50_ms REAL NOT NULL DEFAULT 0,
    latency_p95_ms REAL NOT NULL DEFAULT 0,
    latency_p99_ms REAL NOT NULL DEFAULT 0,
    rps REAL NOT NULL DEFAULT 0,
    startup_ms REAL NOT NULL DEFAULT 0,
    bundle_gzip_bytes INTEGER NOT NULL DEFAULT 0,
    cpu_ms_per_req REAL NOT NULL DEFAULT 0,
    estimated_cost_per_1m REAL NOT NULL DEFAULT 0,
    metrics_json TEXT NOT NULL,
    checks_json TEXT NOT NULL,
    artifact_key TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS migration_runs (
    id TEXT PRIMARY KEY,
    cf_version TEXT NOT NULL,
    status TEXT NOT NULL,
    total_frameworks INTEGER NOT NULL DEFAULT 0,
    passed INTEGER NOT NULL DEFAULT 0,
    partial INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    triggered_by TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS migration_results (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    framework_id TEXT NOT NULL,
    framework_name TEXT NOT NULL,
    category TEXT NOT NULL,
    migration_mode TEXT NOT NULL,
    generator_version TEXT,
    framework_version TEXT,
    cf_version TEXT NOT NULL,
    status TEXT NOT NULL,
    failed_stage TEXT,
    failure_class TEXT NOT NULL DEFAULT 'none',
    stages_json TEXT NOT NULL,
    transfer_audit_json TEXT NOT NULL,
    bundle_gzip_bytes INTEGER NOT NULL DEFAULT 0,
    startup_ms REAL NOT NULL DEFAULT 0,
    smoke_ttfb_ms REAL NOT NULL DEFAULT 0,
    git_diff_summary_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1,
    flaky_recovered INTEGER NOT NULL DEFAULT 0,
    first_attempt_status TEXT,
    first_attempt_failure_class TEXT,
    artifact_key TEXT,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS cf_releases (
    version TEXT PRIMARY KEY,
    dist_tag TEXT NOT NULL DEFAULT 'latest',
    source TEXT NOT NULL,
    detected_at TEXT NOT NULL,
    migration_run_id TEXT,
    status TEXT NOT NULL DEFAULT 'detected'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_eval_task_results_run_id ON eval_task_results(run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_eval_task_results_task_score ON eval_task_results(task_id, frontier_score DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_eval_runs_model ON eval_runs(model, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_migration_results_run_id ON migration_results(run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_migration_results_fw_created ON migration_results(framework_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_cf_releases_detected ON cf_releases(detected_at DESC)`,
];

const MIGRATION_ALTER_STATEMENTS = [
  `ALTER TABLE migration_results ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE migration_results ADD COLUMN flaky_recovered INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE migration_results ADD COLUMN first_attempt_status TEXT`,
  `ALTER TABLE migration_results ADD COLUMN first_attempt_failure_class TEXT`,
];

export async function ensureSchema(db: D1Database): Promise<void> {
  if (!schemaInitPromise) {
    schemaInitPromise = (async () => {
      for (const sql of SCHEMA_STATEMENTS) {
        await db.prepare(sql).run();
      }
      // Best-effort upgrade for existing SQLite databases created prior to retry metadata columns.
      for (const alterSql of MIGRATION_ALTER_STATEMENTS) {
        try {
          await db.prepare(alterSql).run();
        } catch {
          // Column already exists.
        }
      }
    })().catch((err) => {
      schemaInitPromise = null;
      throw err;
    });
  }
  await schemaInitPromise;
}

export async function createEvalRun(
  db: D1Database,
  run: Pick<EvalRunSummary, "id" | "model" | "provider" | "agentMode" | "status" | "taskIds" | "startedAt">,
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `INSERT OR REPLACE INTO eval_runs (
        id, model, provider, agent_mode, status, task_ids_json,
        composite_score, avg_cost_per_1m, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`,
    )
    .bind(
      run.id,
      run.model,
      run.provider,
      run.agentMode,
      run.status,
      JSON.stringify(run.taskIds),
      run.startedAt,
    )
    .run();
}

export async function updateEvalRun(
  db: D1Database,
  id: string,
  fields: Partial<Pick<EvalRunSummary, "status" | "compositeScore" | "avgCostPer1M" | "finishedAt">>,
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `UPDATE eval_runs SET
        status = COALESCE(?, status),
        composite_score = COALESCE(?, composite_score),
        avg_cost_per_1m = COALESCE(?, avg_cost_per_1m),
        finished_at = COALESCE(?, finished_at)
      WHERE id = ?`,
    )
    .bind(
      fields.status ?? null,
      fields.compositeScore ?? null,
      fields.avgCostPer1M ?? null,
      fields.finishedAt ?? null,
      id,
    )
    .run();
}

export async function insertEvalTaskResult(
  db: D1Database,
  res: EvalTaskResult,
): Promise<void> {
  await ensureSchema(db);
  const metricsPayload = {
    latency: res.latency,
    resources: res.resources,
    score: res.score,
    agentTurns: res.agentTurns,
    agentDurationMs: res.agentDurationMs,
    evalDurationMs: res.evalDurationMs,
    attempts: res.attempts,
    retried: res.retried,
    flakyRecovered: res.flakyRecovered,
    firstAttemptStatus: res.firstAttemptStatus,
    errorMessage: res.errorMessage,
  };
  await db
    .prepare(
      `INSERT OR REPLACE INTO eval_task_results (
        id, run_id, task_id, status, frontier_score, correctness_score,
        speed_score, resource_score, architecture_score,
        latency_p50_ms, latency_p95_ms, latency_p99_ms, rps, startup_ms,
        bundle_gzip_bytes, cpu_ms_per_req, estimated_cost_per_1m,
        metrics_json, checks_json, artifact_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      res.id,
      res.runId,
      res.taskId,
      res.status,
      res.score.total,
      res.score.correctness,
      res.score.speed,
      res.score.resourceEfficiency,
      res.score.architecture,
      res.latency.p50Ms,
      res.latency.p95Ms,
      res.latency.p99Ms,
      res.latency.rps,
      res.resources.startupCpuMs || res.resources.startupWallMs,
      res.resources.bundleGzipBytes,
      res.resources.cpuMsPerReq,
      res.resources.estimatedCostPer1MOpsUsd,
      JSON.stringify(metricsPayload),
      JSON.stringify(res.checks),
      res.artifactKey ?? null,
      res.createdAt,
    )
    .run();
}

export async function ingestEvalRun(
  db: D1Database,
  summary: EvalRunSummary,
): Promise<void> {
  await ensureSchema(db);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT OR REPLACE INTO eval_runs (
          id, model, provider, agent_mode, status, task_ids_json,
          composite_score, avg_cost_per_1m, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        summary.id,
        summary.model,
        summary.provider,
        summary.agentMode,
        summary.status,
        JSON.stringify(summary.taskIds),
        summary.compositeScore,
        summary.avgCostPer1M,
        summary.startedAt,
        summary.finishedAt ?? null,
      ),
  ];

  for (const res of summary.results ?? []) {
    const metricsPayload = {
      latency: res.latency,
      resources: res.resources,
      score: res.score,
      agentTurns: res.agentTurns,
      agentDurationMs: res.agentDurationMs,
      evalDurationMs: res.evalDurationMs,
      attempts: res.attempts,
      retried: res.retried,
      flakyRecovered: res.flakyRecovered,
      firstAttemptStatus: res.firstAttemptStatus,
      errorMessage: res.errorMessage,
    };
    stmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO eval_task_results (
            id, run_id, task_id, status, frontier_score, correctness_score,
            speed_score, resource_score, architecture_score,
            latency_p50_ms, latency_p95_ms, latency_p99_ms, rps, startup_ms,
            bundle_gzip_bytes, cpu_ms_per_req, estimated_cost_per_1m,
            metrics_json, checks_json, artifact_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          res.id,
          summary.id,
          res.taskId,
          res.status,
          res.score.total,
          res.score.correctness,
          res.score.speed,
          res.score.resourceEfficiency,
          res.score.architecture,
          res.latency.p50Ms,
          res.latency.p95Ms,
          res.latency.p99Ms,
          res.latency.rps,
          res.resources.startupCpuMs || res.resources.startupWallMs,
          res.resources.bundleGzipBytes,
          res.resources.cpuMsPerReq,
          res.resources.estimatedCostPer1MOpsUsd,
          JSON.stringify(metricsPayload),
          JSON.stringify(res.checks),
          res.artifactKey ?? null,
          res.createdAt,
        ),
    );
  }
  await db.batch(stmts);
}

export async function listEvalRuns(
  db: D1Database,
  limit = 25,
): Promise<EvalRunSummary[]> {
  await ensureSchema(db);
  const { results } = await db
    .prepare(
      `SELECT id, model, provider, agent_mode, status, task_ids_json,
              composite_score, avg_cost_per_1m, started_at, finished_at
       FROM eval_runs
       ORDER BY started_at DESC
       LIMIT ?`,
    )
    .bind(limit)
    .all<Record<string, unknown>>();

  return (results ?? []).map(mapEvalRunRow);
}

export async function getEvalRunDetail(
  db: D1Database,
  runId: string,
): Promise<EvalRunSummary | null> {
  await ensureSchema(db);
  const runRow = await db
    .prepare(
      `SELECT id, model, provider, agent_mode, status, task_ids_json,
              composite_score, avg_cost_per_1m, started_at, finished_at
       FROM eval_runs WHERE id = ?`,
    )
    .bind(runId)
    .first<Record<string, unknown>>();

  if (!runRow) return null;

  const { results } = await db
    .prepare(
      `SELECT * FROM eval_task_results WHERE run_id = ? ORDER BY created_at ASC`,
    )
    .bind(runId)
    .all<Record<string, unknown>>();

  return {
    ...mapEvalRunRow(runRow),
    results: (results ?? []).map(mapEvalTaskResultRow),
  };
}

export async function getLeaderboard(db: D1Database): Promise<LeaderboardRow[]> {
  await ensureSchema(db);
  const { results: runRows } = await db
    .prepare(
      `SELECT r.id, r.model, r.provider, r.composite_score, r.avg_cost_per_1m, r.started_at
       FROM eval_runs r
       WHERE r.status = 'completed'
       ORDER BY r.composite_score DESC, r.started_at DESC
       LIMIT 100`,
    )
    .all<Record<string, unknown>>();

  const byModel = new Map<string, Record<string, unknown>>();
  for (const row of runRows ?? []) {
    const key = `${String(row.provider)}:${String(row.model)}`;
    if (!byModel.has(key)) {
      byModel.set(key, row);
    }
  }

  const out: LeaderboardRow[] = [];
  for (const row of byModel.values()) {
    const runId = String(row.id);
    const { results: taskRows } = await db
      .prepare(`SELECT * FROM eval_task_results WHERE run_id = ?`)
      .bind(runId)
      .all<Record<string, unknown>>();

    const tasks = taskRows ?? [];
    const n = Math.max(1, tasks.length);
    const passed = tasks.filter((t) => String(t.status) === "passed").length;
    const avg = (col: string) =>
      Math.round(
        (tasks.reduce((s, t) => s + Number(t[col] ?? 0), 0) / n) * 10,
      ) / 10;

    out.push({
      model: String(row.model),
      provider: String(row.provider) as AgentProvider,
      latestRunId: runId,
      tasksAttempted: tasks.length,
      tasksPassed: passed,
      compositeScore: Number(row.composite_score ?? 0),
      correctnessAvg: avg("correctness_score"),
      speedAvg: avg("speed_score"),
      resourceAvg: avg("resource_score"),
      architectureAvg: avg("architecture_score"),
      avgP99Ms: avg("latency_p99_ms"),
      avgRps: avg("rps"),
      avgCostPer1M:
        Math.round(
          (tasks.reduce((s, t) => s + Number(t.estimated_cost_per_1m ?? 0), 0) /
            n) *
            10000,
        ) / 10000,
      lastRunAt: String(row.started_at),
    });
  }

  out.sort((a, b) => b.compositeScore - a.compositeScore);
  return out;
}

export async function createMigrationRun(
  db: D1Database,
  run: Pick<
    MigrationRunSummary,
    "id" | "cfVersion" | "status" | "totalFrameworks" | "triggeredBy" | "startedAt"
  >,
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `INSERT OR REPLACE INTO migration_runs (
        id, cf_version, status, total_frameworks, passed, partial, failed,
        triggered_by, started_at
      ) VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?)`,
    )
    .bind(
      run.id,
      run.cfVersion,
      run.status,
      run.totalFrameworks,
      run.triggeredBy,
      run.startedAt,
    )
    .run();
}

export async function updateMigrationRun(
  db: D1Database,
  id: string,
  fields: Partial<
    Pick<
      MigrationRunSummary,
      "cfVersion" | "status" | "passed" | "partial" | "failed" | "finishedAt"
    >
  >,
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `UPDATE migration_runs SET
        cf_version = COALESCE(?, cf_version),
        status = COALESCE(?, status),
        passed = COALESCE(?, passed),
        partial = COALESCE(?, partial),
        failed = COALESCE(?, failed),
        finished_at = COALESCE(?, finished_at)
      WHERE id = ?`,
    )
    .bind(
      fields.cfVersion ?? null,
      fields.status ?? null,
      fields.passed ?? null,
      fields.partial ?? null,
      fields.failed ?? null,
      fields.finishedAt ?? null,
      id,
    )
    .run();
}

export async function insertMigrationResult(
  db: D1Database,
  res: MigrationFrameworkResult,
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `INSERT OR REPLACE INTO migration_results (
        id, run_id, framework_id, framework_name, category, migration_mode,
        generator_version, framework_version, cf_version, status, failed_stage,
        failure_class, stages_json, transfer_audit_json, bundle_gzip_bytes,
        startup_ms, smoke_ttfb_ms, git_diff_summary_json, attempts,
        flaky_recovered, first_attempt_status, first_attempt_failure_class,
        artifact_key, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      res.id,
      res.runId,
      res.frameworkId,
      res.frameworkName,
      res.category,
      res.migrationMode,
      res.generatorVersion ?? null,
      res.frameworkVersion ?? null,
      res.cfVersion,
      res.status,
      res.failedStage ?? null,
      res.failureClass,
      JSON.stringify(res.stages),
      JSON.stringify(res.transferAudit),
      res.bundleGzipBytes,
      res.startupMs,
      res.smokeTtfbMs,
      JSON.stringify(res.gitDiffSummary),
      res.attempts ?? 1,
      res.flakyRecovered ? 1 : 0,
      res.firstAttemptStatus ?? null,
      res.firstAttemptFailureClass ?? null,
      res.artifactKey ?? null,
      res.durationMs,
      res.createdAt,
    )
    .run();
}

export async function ingestMigrationRun(
  db: D1Database,
  summary: MigrationRunSummary,
): Promise<void> {
  await ensureSchema(db);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT OR REPLACE INTO migration_runs (
          id, cf_version, status, total_frameworks, passed, partial, failed,
          triggered_by, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        summary.id,
        summary.cfVersion,
        summary.status,
        summary.totalFrameworks,
        summary.passed,
        summary.partial,
        summary.failed,
        summary.triggeredBy,
        summary.startedAt,
        summary.finishedAt ?? null,
      ),
  ];

  for (const res of summary.results ?? []) {
    stmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO migration_results (
            id, run_id, framework_id, framework_name, category, migration_mode,
            generator_version, framework_version, cf_version, status, failed_stage,
            failure_class, stages_json, transfer_audit_json, bundle_gzip_bytes,
            startup_ms, smoke_ttfb_ms, git_diff_summary_json, attempts,
            flaky_recovered, first_attempt_status, first_attempt_failure_class,
            artifact_key, duration_ms, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          res.id,
          summary.id,
          res.frameworkId,
          res.frameworkName,
          res.category,
          res.migrationMode,
          res.generatorVersion ?? null,
          res.frameworkVersion ?? null,
          res.cfVersion,
          res.status,
          res.failedStage ?? null,
          res.failureClass,
          JSON.stringify(res.stages),
          JSON.stringify(res.transferAudit),
          res.bundleGzipBytes,
          res.startupMs,
          res.smokeTtfbMs,
          JSON.stringify(res.gitDiffSummary),
          res.attempts ?? 1,
          res.flakyRecovered ? 1 : 0,
          res.firstAttemptStatus ?? null,
          res.firstAttemptFailureClass ?? null,
          res.artifactKey ?? null,
          res.durationMs,
          res.createdAt,
        ),
    );
  }
  await db.batch(stmts);
}

export async function listMigrationRuns(
  db: D1Database,
  limit = 25,
): Promise<MigrationRunSummary[]> {
  await ensureSchema(db);
  const { results } = await db
    .prepare(
      `SELECT * FROM migration_runs ORDER BY started_at DESC LIMIT ?`,
    )
    .bind(limit)
    .all<Record<string, unknown>>();

  return (results ?? []).map(mapMigrationRunRow);
}

/**
 * Loads completed migration runs paired with lightweight per-framework scalar
 * results (omitting heavy JSON stage/audit/diff blobs) for trend & diff charts.
 */
export async function listMigrationRunsSlim(
  db: D1Database,
  limit = 50,
): Promise<MigrationRunWithLiteResults[]> {
  await ensureSchema(db);
  const clampedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const { results: runRows } = await db
    .prepare(
      `SELECT * FROM migration_runs WHERE status = 'completed' ORDER BY started_at DESC LIMIT ?`,
    )
    .bind(clampedLimit)
    .all<Record<string, unknown>>();

  if (!runRows || runRows.length === 0) {
    return [];
  }

  const runs = runRows.map(mapMigrationRunRow);
  const runIds = runs.map((r) => r.id);
  const placeholders = runIds.map(() => "?").join(", ");

  const { results: itemRows } = await db
    .prepare(
      `SELECT run_id, framework_id, framework_name, generator_version,
              framework_version, cf_version, status, failed_stage,
              failure_class, bundle_gzip_bytes, startup_ms, smoke_ttfb_ms
       FROM migration_results
       WHERE run_id IN (${placeholders})`,
    )
    .bind(...runIds)
    .all<Record<string, unknown>>();

  const byRunId = new Map<string, MigrationResultLite[]>();
  for (const row of itemRows ?? []) {
    const rId = String(row.run_id);
    let bucket = byRunId.get(rId);
    if (!bucket) {
      bucket = [];
      byRunId.set(rId, bucket);
    }
    bucket.push({
      frameworkId: String(row.framework_id),
      frameworkName: String(row.framework_name),
      generatorVersion: row.generator_version
        ? String(row.generator_version)
        : null,
      frameworkVersion: row.framework_version
        ? String(row.framework_version)
        : null,
      cfVersion: String(row.cf_version),
      status: String(row.status) as MigrationResultLite["status"],
      failedStage: row.failed_stage
        ? (String(row.failed_stage) as MigrationResultLite["failedStage"])
        : null,
      failureClass: String(
        row.failure_class,
      ) as MigrationResultLite["failureClass"],
      bundleGzipBytes: Number(row.bundle_gzip_bytes ?? 0),
      startupMs: Number(row.startup_ms ?? 0),
      smokeTtfbMs: Number(row.smoke_ttfb_ms ?? 0),
    });
  }

  return runs.map((run) => ({
    ...run,
    results: byRunId.get(run.id) ?? [],
  }));
}

export async function getMigrationRunDetail(
  db: D1Database,
  runId: string,
): Promise<MigrationRunSummary | null> {
  await ensureSchema(db);
  const runRow = await db
    .prepare(`SELECT * FROM migration_runs WHERE id = ?`)
    .bind(runId)
    .first<Record<string, unknown>>();

  if (!runRow) return null;

  const { results } = await db
    .prepare(
      `SELECT * FROM migration_results WHERE run_id = ? ORDER BY created_at ASC`,
    )
    .bind(runId)
    .all<Record<string, unknown>>();

  return {
    ...mapMigrationRunRow(runRow),
    results: (results ?? []).map(mapMigrationResultRow),
  };
}

export async function getLatestMigrationMatrix(
  db: D1Database,
): Promise<MigrationRunSummary | null> {
  await ensureSchema(db);
  const latest = await db
    .prepare(
      `SELECT id FROM migration_runs ORDER BY started_at DESC LIMIT 1`,
    )
    .first<{ id: string }>();
  if (!latest?.id) return null;
  return getMigrationRunDetail(db, latest.id);
}

export async function listCfReleases(
  db: D1Database,
  limit = 20,
): Promise<CfReleaseRecord[]> {
  await ensureSchema(db);
  const { results } = await db
    .prepare(
      `SELECT version, dist_tag, source, detected_at, migration_run_id, status
       FROM cf_releases
       ORDER BY detected_at DESC
       LIMIT ?`,
    )
    .bind(limit)
    .all<Record<string, unknown>>();
  return (results ?? []).map(mapCfReleaseRow);
}

export async function getCfRelease(
  db: D1Database,
  version: string,
): Promise<CfReleaseRecord | null> {
  await ensureSchema(db);
  const row = await db
    .prepare(
      `SELECT version, dist_tag, source, detected_at, migration_run_id, status
       FROM cf_releases WHERE version = ?`,
    )
    .bind(version)
    .first<Record<string, unknown>>();
  return row ? mapCfReleaseRow(row) : null;
}

export async function recordCfReleaseIfNew(
  db: D1Database,
  rec: CfReleaseRecord,
): Promise<{ inserted: boolean; record: CfReleaseRecord }> {
  await ensureSchema(db);
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO cf_releases (
        version, dist_tag, source, detected_at, migration_run_id, status
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      rec.version,
      rec.distTag,
      rec.source,
      rec.detectedAt,
      rec.migrationRunId ?? null,
      rec.status,
    )
    .run();
  const inserted = Number(res.meta?.changes ?? 0) > 0;
  const existing = (await getCfRelease(db, rec.version)) ?? rec;
  return { inserted, record: existing };
}

export async function updateCfRelease(
  db: D1Database,
  version: string,
  fields: Partial<Pick<CfReleaseRecord, "migrationRunId" | "status" | "source">>,
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `UPDATE cf_releases SET
        migration_run_id = COALESCE(?, migration_run_id),
        status = COALESCE(?, status),
        source = COALESCE(?, source)
       WHERE version = ?`,
    )
    .bind(
      fields.migrationRunId ?? null,
      fields.status ?? null,
      fields.source ?? null,
      version,
    )
    .run();
}

function mapCfReleaseRow(row: Record<string, unknown>): CfReleaseRecord {
  return {
    version: String(row.version),
    distTag: String(row.dist_tag ?? "latest"),
    source: String(row.source),
    detectedAt: String(row.detected_at),
    migrationRunId: row.migration_run_id ? String(row.migration_run_id) : null,
    status: String(row.status) as CfReleaseRecord["status"],
  };
}

function mapEvalRunRow(row: Record<string, unknown>): EvalRunSummary {
  return {
    id: String(row.id),
    model: String(row.model),
    provider: String(row.provider) as AgentProvider,
    agentMode: String(row.agent_mode),
    status: String(row.status) as EvalRunSummary["status"],
    taskIds: safeJsonParse<string[]>(row.task_ids_json, []),
    compositeScore: Number(row.composite_score ?? 0),
    avgCostPer1M: Number(row.avg_cost_per_1m ?? 0),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : undefined,
  };
}

function mapEvalTaskResultRow(row: Record<string, unknown>): EvalTaskResult {
  const payload = safeJsonParse<{
    latency?: LatencyHistogram;
    resources?: ResourceMetrics;
    score?: FrontierScoreBreakdown;
    agentTurns?: number;
    agentDurationMs?: number;
    evalDurationMs?: number;
    attempts?: number;
    retried?: boolean;
    flakyRecovered?: boolean;
    firstAttemptStatus?: EvalTaskResult["status"];
    errorMessage?: string;
  }>(row.metrics_json, {});

  const fallbackScore: FrontierScoreBreakdown = {
    total: Number(row.frontier_score ?? 0),
    correctness: Number(row.correctness_score ?? 0),
    speed: Number(row.speed_score ?? 0),
    resourceEfficiency: Number(row.resource_score ?? 0),
    architecture: Number(row.architecture_score ?? 0),
    grade: "F",
    gatedByCorrectness: false,
  };

  return {
    id: String(row.id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    status: String(row.status) as EvalTaskResult["status"],
    score: payload.score ?? fallbackScore,
    latency: payload.latency ?? {
      count: 0,
      errors: 0,
      p50Ms: Number(row.latency_p50_ms ?? 0),
      p90Ms: 0,
      p95Ms: Number(row.latency_p95_ms ?? 0),
      p99Ms: Number(row.latency_p99_ms ?? 0),
      maxMs: 0,
      meanMs: 0,
      rps: Number(row.rps ?? 0),
    },
    resources: payload.resources ?? {
      bundleRawBytes: 0,
      bundleGzipBytes: Number(row.bundle_gzip_bytes ?? 0),
      assetBytes: 0,
      startupCpuMs: Number(row.startup_ms ?? 0),
      startupWallMs: Number(row.startup_ms ?? 0),
      cpuMsPerReq: Number(row.cpu_ms_per_req ?? 0),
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
      workloadOps: 0,
      estimatedCostPer1MOpsUsd: Number(row.estimated_cost_per_1m ?? 0),
    },
    checks: safeJsonParse<CheckResult[]>(row.checks_json, []),
    agentTurns: payload.agentTurns,
    agentDurationMs: payload.agentDurationMs,
    evalDurationMs: payload.evalDurationMs ?? 0,
    attempts: payload.attempts ?? 1,
    retried: payload.retried ?? (payload.attempts ? payload.attempts > 1 : false),
    flakyRecovered: payload.flakyRecovered ?? false,
    firstAttemptStatus: payload.firstAttemptStatus,
    artifactKey: row.artifact_key ? String(row.artifact_key) : undefined,
    errorMessage: payload.errorMessage,
    createdAt: String(row.created_at),
  };
}

function mapMigrationRunRow(row: Record<string, unknown>): MigrationRunSummary {
  return {
    id: String(row.id),
    cfVersion: String(row.cf_version),
    status: String(row.status) as MigrationRunSummary["status"],
    totalFrameworks: Number(row.total_frameworks ?? 0),
    passed: Number(row.passed ?? 0),
    partial: Number(row.partial ?? 0),
    failed: Number(row.failed ?? 0),
    triggeredBy: String(row.triggered_by),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : undefined,
  };
}

function mapMigrationResultRow(
  row: Record<string, unknown>,
): MigrationFrameworkResult {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    frameworkId: String(row.framework_id),
    frameworkName: String(row.framework_name),
    category: String(row.category) as MigrationFrameworkResult["category"],
    migrationMode: String(
      row.migration_mode,
    ) as MigrationFrameworkResult["migrationMode"],
    generatorVersion: row.generator_version
      ? String(row.generator_version)
      : null,
    frameworkVersion: row.framework_version
      ? String(row.framework_version)
      : null,
    cfVersion: String(row.cf_version),
    status: String(row.status) as MigrationFrameworkResult["status"],
    failedStage: row.failed_stage
      ? (String(row.failed_stage) as MigrationFrameworkResult["failedStage"])
      : null,
    failureClass: String(
      row.failure_class,
    ) as MigrationFrameworkResult["failureClass"],
    stages: safeJsonParse(row.stages_json, []),
    transferAudit: safeJsonParse(row.transfer_audit_json, {
      passed: false,
      requiredPassed: 0,
      requiredTotal: 0,
      recommendedPassed: 0,
      recommendedTotal: 0,
      hasCloudflareConfig: false,
      hasBuildOutput: false,
      hasExpectedAdapter: false,
      hasModuleType: false,
      hasUnresolvedTodos: false,
      todoItems: [],
      conflictingAdapters: [],
      checks: [],
    }),
    bundleRawBytes: 0,
    bundleGzipBytes: Number(row.bundle_gzip_bytes ?? 0),
    assetBytes: 0,
    startupMs: Number(row.startup_ms ?? 0),
    smokeTtfbMs: Number(row.smoke_ttfb_ms ?? 0),
    gitDiffSummary: safeJsonParse(row.git_diff_summary_json, {
      added: [],
      modified: [],
      deleted: [],
      totalFilesChanged: 0,
    }),
    attempts: Number(row.attempts ?? 1),
    retried: Number(row.attempts ?? 1) > 1,
    flakyRecovered: Boolean(Number(row.flaky_recovered ?? 0)),
    firstAttemptStatus: row.first_attempt_status
      ? (String(row.first_attempt_status) as MigrationFrameworkResult["status"])
      : undefined,
    firstAttemptFailureClass: row.first_attempt_failure_class
      ? (String(row.first_attempt_failure_class) as MigrationFrameworkResult["failureClass"])
      : undefined,
    artifactKey: row.artifact_key ? String(row.artifact_key) : undefined,
    durationMs: Number(row.duration_ms ?? 0),
    createdAt: String(row.created_at),
  };
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
