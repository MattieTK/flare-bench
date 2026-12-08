import type { ResourceMetrics } from "./types.ts";

/**
 * Official Cloudflare Workers Paid plan pricing coefficients (USD).
 * Used to convert raw measured runtime resource consumption during a workload
 * into normalized $/1M operations so agent efficiency can be compared apples-to-apples.
 */
export const CLOUDFLARE_PRICING = {
  workerRequestsPerMillionUsd: 0.30,
  workerCpuMsPerMillionUsd: 0.02, // $0.02 per million CPU-ms
  d1RowsReadPerMillionUsd: 0.001, // $0.001 per million rows read
  d1RowsWrittenPerMillionUsd: 1.00, // $1.00 per million rows written
  doRequestsPerMillionUsd: 0.15, // $0.15 per million DO requests
  doSqliteRowsReadPerMillionUsd: 0.001,
  doSqliteRowsWrittenPerMillionUsd: 1.00,
  kvReadsPerMillionUsd: 0.50,
  kvWritesPerMillionUsd: 5.00,
  r2ClassAPerMillionUsd: 4.50,
  r2ClassBPerMillionUsd: 0.36,
  queueOpsPerMillionUsd: 0.40, // 3 ops per msg (write, read, delete) handled via multiplier or raw ops
  workflowStepsPerMillionUsd: 0.30,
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
