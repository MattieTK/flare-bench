-- Flare-bench D1 SQLite Schema (Direction 1: Agent Evals + Direction 2: cf Migration Matrix)

CREATE TABLE IF NOT EXISTS eval_runs (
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
);

CREATE TABLE IF NOT EXISTS eval_task_results (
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
);

CREATE TABLE IF NOT EXISTS migration_runs (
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
);

CREATE TABLE IF NOT EXISTS migration_results (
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
);

CREATE TABLE IF NOT EXISTS cf_releases (
  version TEXT PRIMARY KEY,
  dist_tag TEXT NOT NULL DEFAULT 'latest',
  source TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  migration_run_id TEXT,
  status TEXT NOT NULL DEFAULT 'detected'
);

CREATE INDEX IF NOT EXISTS idx_eval_task_results_run_id ON eval_task_results(run_id);
CREATE INDEX IF NOT EXISTS idx_eval_task_results_task_score ON eval_task_results(task_id, frontier_score DESC);
CREATE INDEX IF NOT EXISTS idx_eval_runs_model ON eval_runs(model, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_migration_results_run_id ON migration_results(run_id);
CREATE INDEX IF NOT EXISTS idx_migration_results_fw_created ON migration_results(framework_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cf_releases_detected ON cf_releases(detected_at DESC);
