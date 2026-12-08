import type {
  AgentProvider,
  CfReleaseRecord,
  EvalRunSummary,
  EvalTaskSpec,
  FrameworkMigrationSpec,
  FrameworkPopularityMeta,
  LeaderboardRow,
  LiveRunEvent,
  MigrationRunSummary,
} from "@flare-bench/core";

export interface HealthInfo {
  ok: boolean;
  env: string;
  timestamp: string;
  cfTargetVersion?: string;
  lastSeenCfVersion?: string;
  releaseWatchSchedule?: string;
  dailySweepSchedule?: string;
  minRetryFailedCount?: number;
}

export interface ReleaseCheckResponse {
  ok: boolean;
  distTag: string;
  currentVersion: string;
  previousVersion: string | null;
  isNewRelease: boolean;
  triggered: boolean;
  dryRun?: boolean;
  seedOnly?: boolean;
  reason?: string;
  runId?: string;
  workflowInstanceId?: string;
  retryFailedCount?: number;
}

export interface MigrationAttemptLogs {
  attempt: number;
  doName: string;
  logs: LiveRunEvent[];
  artifactKey: string | null;
}

export interface MigrationFrameworkLogsResponse {
  runId: string;
  frameworkId: string;
  totalAttempts: number;
  canonicalArtifactKey: string | null;
  attempts: MigrationAttemptLogs[];
}

export interface DynamicProbeResult {
  ok: boolean;
  loadMs: number;
  coldMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  iterations: number;
  sampleResponse: unknown;
  egressBlocked: boolean;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) {
    throw new Error(`${path} failed (${res.status}): ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`${path} failed (${res.status}): ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => getJson<HealthInfo>("/api/health"),
  tasks: () => getJson<{ tasks: EvalTaskSpec[] }>("/api/tasks"),
  frameworks: () =>
    getJson<{
      frameworks: FrameworkMigrationSpec[];
      popularityMeta?: FrameworkPopularityMeta;
    }>("/api/frameworks"),
  refreshPopularity: () =>
    postJson<{
      frameworks: FrameworkMigrationSpec[];
      popularityMeta?: FrameworkPopularityMeta;
    }>("/api/frameworks/refresh-popularity", {}),
  leaderboard: () =>
    getJson<{ leaderboard: LeaderboardRow[]; cachedAt?: string }>(
      "/api/leaderboard",
    ),
  listEvalRuns: () => getJson<{ runs: EvalRunSummary[] }>("/api/eval/runs"),
  getEvalRun: (id: string) =>
    getJson<{ run: EvalRunSummary }>(`/api/eval/runs/${encodeURIComponent(id)}`),
  triggerEvalRun: (payload: {
    model: string;
    provider: AgentProvider;
    taskIds?: string[];
    cliCommand?: string;
    retryFailedCount?: number;
  }) =>
    postJson<{ runId: string; workflowInstanceId: string; status: string }>(
      "/api/eval/runs",
      payload,
    ),
  listMigrationRuns: () =>
    getJson<{ runs: MigrationRunSummary[] }>("/api/migrate/runs"),
  getLatestMigration: () =>
    getJson<{ run: MigrationRunSummary | null }>("/api/migrate/runs/latest"),
  getMigrationRun: (id: string) =>
    getJson<{ run: MigrationRunSummary }>(
      `/api/migrate/runs/${encodeURIComponent(id)}`,
    ),
  triggerMigrationRun: (payload: {
    frameworkIds?: string[];
    triggeredBy?: string;
    refreshCfLatest?: boolean;
    retryFailedCount?: number;
    targetCfVersion?: string;
  }) =>
    postJson<{ runId: string; workflowInstanceId: string; status: string }>(
      "/api/migrate/runs",
      payload,
    ),
  listReleases: () =>
    getJson<{ releases: CfReleaseRecord[]; lastSeenVersion: string | null }>(
      "/api/releases",
    ),
  checkRelease: (payload: {
    distTag?: string;
    force?: boolean;
    dryRun?: boolean;
    seedOnly?: boolean;
    retryFailedCount?: number;
  } = {}) => postJson<ReleaseCheckResponse>("/api/releases/check", payload),
  getArtifact: async (key: string): Promise<string> => {
    const res = await fetch(`/api/artifacts/${encodeURIComponent(key)}`);
    if (!res.ok) throw new Error(`Artifact fetch failed (${res.status})`);
    return res.text();
  },
  getRunLogs: (runId: string, afterSeq = 0) =>
    getJson<{ logs: LiveRunEvent[] }>(
      `/api/runs/${encodeURIComponent(runId)}/logs?afterSeq=${afterSeq}`,
    ),
  getMigrationFrameworkLogs: (runId: string, frameworkId: string) =>
    getJson<MigrationFrameworkLogsResponse>(
      `/api/migrate/runs/${encodeURIComponent(runId)}/frameworks/${encodeURIComponent(frameworkId)}/logs`,
    ),
  runDynamicProbe: (iterations = 15) =>
    postJson<DynamicProbeResult>("/api/dynamic-probe", { iterations }),
};

export function connectRunWebSocket(
  runId: string,
  onEvent: (ev: LiveRunEvent) => void,
  onStatus?: (state: "open" | "closed" | "error") => void,
): () => void {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(
    `${proto}//${window.location.host}/api/ws/${encodeURIComponent(runId)}`,
  );

  ws.onopen = () => onStatus?.("open");
  ws.onclose = () => onStatus?.("closed");
  ws.onerror = () => onStatus?.("error");
  ws.onmessage = (msg) => {
    try {
      const ev = JSON.parse(String(msg.data)) as LiveRunEvent;
      onEvent(ev);
    } catch {
      // ignore
    }
  };

  return () => {
    try {
      ws.close();
    } catch {
      // ignore
    }
  };
}
