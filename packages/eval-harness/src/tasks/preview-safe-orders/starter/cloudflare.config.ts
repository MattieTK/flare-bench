import {
  bindings,
  defineConfig,
  exports as cfExports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "orders",
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      InventoryDO: cfExports.durableObject({ storage: "sqlite" }),
    },
    env: {
      INVENTORY: bindings.durableObject({ worker: "orders", exportName: "InventoryDO" }),
      AUDIT: bindings.worker({ worker: "orders", exportName: "AuditLog" }),
      BILLING: bindings.worker({ worker: "billing" }),
      ORDERS_DB: bindings.d1({ name: "orders", id: "11111111-1111-4111-8111-111111111111" }),
      SETTINGS_KV: bindings.kv({ id: "11111111111111111111111111111111" }),
      RECEIPTS: bindings.r2({ name: "order-receipts" }),
      ORDER_EVENTS: bindings.queue({ name: "order-events" }),
    },
    triggers: [
      triggers.queue({ name: "order-events", maxBatchSize: 10, maxBatchTimeout: 1 }),
      triggers.scheduled({ schedule: "0 3 * * *" }),
    ],
  },
});
