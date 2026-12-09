import { getRate, type UsageDimension } from "./rate-card.ts";
import type { ResourceMetrics } from "./types.ts";

const perMillion = (id: UsageDimension): number => {
  const rate = getRate(id);
  return (rate.usdPerUnit / rate.unitSize) * 1_000_000;
};

/**
 * Per-million marginal rates, derived from the sourced rate card in
 * rate-card.ts. Kept for `estimateCostPer1MOps`, the per-op cost figure on
 * existing results; new code should project a bill with `projectEfficiency`.
 */
export const CLOUDFLARE_PRICING = {
  workerRequestsPerMillionUsd: perMillion("workers.requests"),
  workerCpuMsPerMillionUsd: perMillion("workers.cpuMs"),
  d1RowsReadPerMillionUsd: perMillion("d1.rowsRead"),
  d1RowsWrittenPerMillionUsd: perMillion("d1.rowsWritten"),
  doRequestsPerMillionUsd: perMillion("do.requests"),
  doSqliteRowsReadPerMillionUsd: perMillion("do.rowsRead"),
  doSqliteRowsWrittenPerMillionUsd: perMillion("do.rowsWritten"),
  kvReadsPerMillionUsd: perMillion("kv.reads"),
  kvWritesPerMillionUsd: perMillion("kv.writes"),
  r2ClassAPerMillionUsd: perMillion("r2.classA"),
  r2ClassBPerMillionUsd: perMillion("r2.classB"),
  // Per operation; a delivered message is 3 operations (write, read, delete).
  queueOpsPerMillionUsd: perMillion("queues.operations"),
  workflowStepsPerMillionUsd: perMillion("workflows.steps"),
} as const;

export interface CostEstimateResult {
  totalPer1MOpsUsd: number;
  breakdownUsd: Record<string, number>;
}

/**
 * Normalizes measured resource counts over `workloadOps` into estimated USD per 1,000,000 operations.
 */
export function estimateCostPer1MOps(
  metrics: Partial<ResourceMetrics>,
  workloadOpsInput?: number,
): CostEstimateResult {
  const ops = Math.max(1, workloadOpsInput ?? metrics.workloadOps ?? 1);
  const scale = 1_000_000 / ops;

  const workerReqCount = Math.max(ops, metrics.workloadOps ?? ops);
  const workerRequests =
    (workerReqCount * scale * CLOUDFLARE_PRICING.workerRequestsPerMillionUsd) / 1_000_000;

  const totalCpuMs = (metrics.cpuMsPerReq ?? 0) * workerReqCount;
  const workerCpu =
    (totalCpuMs * scale * CLOUDFLARE_PRICING.workerCpuMsPerMillionUsd) / 1_000_000;

  const d1Read =
    ((metrics.d1RowsRead ?? 0) * scale * CLOUDFLARE_PRICING.d1RowsReadPerMillionUsd) / 1_000_000;
  const d1Write =
    ((metrics.d1RowsWritten ?? 0) * scale * CLOUDFLARE_PRICING.d1RowsWrittenPerMillionUsd) /
    1_000_000;

  const doRequests =
    ((metrics.doRequests ?? 0) * scale * CLOUDFLARE_PRICING.doRequestsPerMillionUsd) / 1_000_000;
  const doRead =
    ((metrics.doSqliteRowsRead ?? 0) * scale * CLOUDFLARE_PRICING.doSqliteRowsReadPerMillionUsd) /
    1_000_000;
  const doWrite =
    ((metrics.doSqliteRowsWritten ?? 0) *
      scale *
      CLOUDFLARE_PRICING.doSqliteRowsWrittenPerMillionUsd) /
    1_000_000;

  const kvRead =
    ((metrics.kvReads ?? 0) * scale * CLOUDFLARE_PRICING.kvReadsPerMillionUsd) / 1_000_000;
  const kvWrite =
    ((metrics.kvWrites ?? 0) * scale * CLOUDFLARE_PRICING.kvWritesPerMillionUsd) / 1_000_000;

  const r2A =
    ((metrics.r2ClassAOps ?? 0) * scale * CLOUDFLARE_PRICING.r2ClassAPerMillionUsd) / 1_000_000;
  const r2B =
    ((metrics.r2ClassBOps ?? 0) * scale * CLOUDFLARE_PRICING.r2ClassBPerMillionUsd) / 1_000_000;

  const queues =
    ((metrics.queueMessages ?? 0) * 3 * scale * CLOUDFLARE_PRICING.queueOpsPerMillionUsd) /
    1_000_000;
  const workflows =
    ((metrics.workflowSteps ?? 0) * scale * CLOUDFLARE_PRICING.workflowStepsPerMillionUsd) /
    1_000_000;

  const breakdownUsd: Record<string, number> = {
    workersRequests: roundUsd(workerRequests),
    workersCpu: roundUsd(workerCpu),
    d1: roundUsd(d1Read + d1Write),
    durableObjects: roundUsd(doRequests + doRead + doWrite),
    kv: roundUsd(kvRead + kvWrite),
    r2: roundUsd(r2A + r2B),
    queues: roundUsd(queues),
    workflows: roundUsd(workflows),
  };

  const totalPer1MOpsUsd = roundUsd(
    Object.values(breakdownUsd).reduce((acc, v) => acc + v, 0),
  );

  return { totalPer1MOpsUsd, breakdownUsd };
}

function roundUsd(value: number): number {
  return Math.round(value * 10000) / 10000;
}
