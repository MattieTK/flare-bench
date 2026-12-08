import {
  bindings,
  defineConfig,
  exports as cfExports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const WORKER_NAME = "durable-etl-pipeline";

export default defineConfig({
  worker: {
    name: WORKER_NAME,
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      BatchDedupeDO: cfExports.durableObject({ storage: "sqlite" }),
      EtlPipelineWorkflow: cfExports.workflow({
        name: "etl-pipeline-workflow",
        limits: { steps: 100 },
      }),
    },
    env: {
      INGEST_DEDUPE_DO: bindings.durableObject({
        worker: WORKER_NAME,
        exportName: "BatchDedupeDO",
      }),
      CATALOG_DB: bindings.d1({ name: "catalog-db" }),
      LAKE_R2: bindings.r2({ name: "lake-r2" }),
      ETL_QUEUE: bindings.queue({ name: "etl-queue" }),
      ETL_WORKFLOW: bindings.workflow({
        name: "etl-pipeline-workflow",
        worker: WORKER_NAME,
        exportName: "EtlPipelineWorkflow",
      }),
    },
    triggers: [triggers.queue({ name: "etl-queue", maxBatchSize: 20 })],
  },
});
