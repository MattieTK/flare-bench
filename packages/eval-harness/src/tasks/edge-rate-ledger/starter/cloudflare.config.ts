import {
  bindings,
  defineConfig,
  exports as cfExports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const WORKER_NAME = "edge-rate-ledger";

export default defineConfig({
  worker: {
    name: WORKER_NAME,
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      TenantMeterDO: cfExports.durableObject({ storage: "sqlite" }),
    },
    env: {
      RATE_DO: bindings.durableObject({
        worker: WORKER_NAME,
        exportName: "TenantMeterDO",
      }),
      LEDGER_DB: bindings.d1({ name: "ledger-db" }),
      TIER_KV: bindings.kv(),
      AUDIT_R2: bindings.r2({ name: "audit-r2" }),
      USAGE_QUEUE: bindings.queue({ name: "usage-queue" }),
    },
    triggers: [triggers.queue({ name: "usage-queue", maxBatchSize: 50 })],
  },
});
