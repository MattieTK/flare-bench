import {
  bindings,
  defineConfig,
  exports as cfExports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const WORKER_NAME = "sandboxed-plugin-mesh";

export default defineConfig({
  worker: {
    name: WORKER_NAME,
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      TenantGuardDO: cfExports.durableObject({ storage: "sqlite" }),
    },
    env: {
      TENANT_GUARD_DO: bindings.durableObject({
        worker: WORKER_NAME,
        exportName: "TenantGuardDO",
      }),
      REGISTRY_DB: bindings.d1({ name: "registry-db" }),
      BUNDLE_R2: bindings.r2({ name: "bundle-r2" }),
      WEBHOOK_QUEUE: bindings.queue({ name: "webhook-queue" }),
      LOADER: bindings.workerLoader(),
    },
    triggers: [triggers.queue({ name: "webhook-queue", maxBatchSize: 20 })],
  },
});
