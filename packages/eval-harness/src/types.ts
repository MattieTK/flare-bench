import type {
  AgentConfig,
  CheckResult,
  EvalTaskSpec,
  LatencyHistogram,
  LiveRunEvent,
} from "@flare-bench/core";

export interface GraderContext {
  baseUrl: string;
  projectDir: string;
  persistDir: string;
  spec: EvalTaskSpec;
  emit: (
    level: "info" | "warn" | "error" | "success",
    message: string,
    data?: Record<string, unknown>,
  ) => void;
}

export interface GraderResult {
  checks: CheckResult[];
  latency: LatencyHistogram;
  workloadOps: number;
  originHits?: number;
  estimatedDoRequests?: number;
  estimatedQueueMessages?: number;
  estimatedWorkflowSteps?: number;
  estimatedKvReads?: number;
  estimatedKvWrites?: number;
  estimatedR2ClassAOps?: number;
  estimatedR2ClassBOps?: number;
  estimatedD1Queries?: number;
  estimatedD1RowsRead?: number;
  estimatedD1RowsWritten?: number;
  notes?: string[];
}

export interface TaskGraderModule {
  taskId: string;
  starterDir: string;
  referenceDir: string;
  grade(ctx: GraderContext): Promise<GraderResult>;
}

export interface EvaluateTaskOptions {
  runId?: string;
  agent: AgentConfig;
  keepWorkspace?: boolean;
  onEvent?: (ev: LiveRunEvent) => void;
}

export interface EvaluateAllOptions extends EvaluateTaskOptions {
  taskIds?: string[];
  retryFailedCount?: number;
}
