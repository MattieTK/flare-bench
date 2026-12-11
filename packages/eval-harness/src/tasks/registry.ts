import { gradedTaskId } from "@flare-bench/core";
import type { TaskGraderModule } from "../types.ts";
import { edgeRateLedgerTask } from "./edge-rate-ledger/grader.ts";
import { collabCrdtEngineTask } from "./collab-crdt-engine/grader.ts";
import { durableEtlPipelineTask } from "./durable-etl-pipeline/grader.ts";
import { edgeCacheShieldTask } from "./edge-cache-shield/grader.ts";
import { sandboxedPluginMeshTask } from "./sandboxed-plugin-mesh/grader.ts";
import { previewSafeOrdersTask } from "./preview-safe-orders/grader.ts";
import { usageMeteringTask } from "./usage-metering/grader.ts";
import { flashSaleTask } from "./flash-sale/grader.ts";
import { ledgerMigrationTask } from "./ledger-migration/grader.ts";
import { recurringAwardsTask } from "./recurring-awards/grader.ts";

export const TASK_MODULES: Record<string, TaskGraderModule> = {
  "edge-rate-ledger": edgeRateLedgerTask,
  "collab-crdt-engine": collabCrdtEngineTask,
  "durable-etl-pipeline": durableEtlPipelineTask,
  "edge-cache-shield": edgeCacheShieldTask,
  "sandboxed-plugin-mesh": sandboxedPluginMeshTask,
  "preview-safe-orders": previewSafeOrdersTask,
  "usage-metering": usageMeteringTask,
  "flash-sale": flashSaleTask,
  "ledger-migration": ledgerMigrationTask,
  "recurring-awards": recurringAwardsTask,
};

/** A task's grader module. A variant has none of its own: it is graded by the task it is a variant of. */
export function getTaskModule(taskId: string): TaskGraderModule | undefined {
  return TASK_MODULES[taskId] ?? TASK_MODULES[gradedTaskId(taskId)];
}
