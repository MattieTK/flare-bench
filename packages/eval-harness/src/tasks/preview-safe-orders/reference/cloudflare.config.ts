import {
  bindings,
  defineConfig,
  exports as cfExports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The resources each context is allowed to touch. A Preview is a build of the
// production Worker with `isPreview` set; staging is a Worker of its own.
const PRODUCTION = {
  worker: "orders",
  billing: "billing",
  d1: { name: "orders", id: "11111111-1111-4111-8111-111111111111" },
  kv: "11111111111111111111111111111111",
  r2: "order-receipts",
  queue: "order-events",
};

const STAGING = {
  worker: "orders-staging",
  billing: "billing-staging",
  d1: { name: "orders-staging", id: "33333333-3333-4333-8333-333333333333" },
  kv: "33333333333333333333333333333333",
  r2: "order-receipts-staging",
  queue: "order-events-staging",
};

const PREVIEW = {
  // A Preview belongs to the production Worker; only its data differs.
  worker: "orders",
  billing: "billing-staging",
  d1: { name: "orders-preview", id: "22222222-2222-4222-8222-222222222222" },
  kv: "22222222222222222222222222222222",
  r2: "order-receipts-preview",
  // Nothing consumes a queue in a Preview, and none exists for them.
  queue: null,
};

export default defineConfig(({ mode, isPreview }) => {
  const target = isPreview ? PREVIEW : mode === "staging" ? STAGING : PRODUCTION;
  return {
    worker: {
      name: target.worker,
      entrypoint,
      compatibilityDate: "2026-12-03",
      compatibilityFlags: ["nodejs_compat"],
      observability: { enabled: true },
      exports: {
        InventoryDO: cfExports.durableObject({ storage: "sqlite" }),
      },
      env: {
        // No binding to InventoryDO or AuditLog: a binding that names a Worker
        // reaches that Worker's deployed instance, which from a Preview is
        // production. The code uses ctx.exports, which stays inside the
        // running Worker in every context.
        BILLING: bindings.worker({ worker: target.billing }),
        ORDERS_DB: bindings.d1(target.d1),
        SETTINGS_KV: bindings.kv({ id: target.kv }),
        RECEIPTS: bindings.r2({ name: target.r2 }),
        ORDER_EVENTS: target.queue !== null && bindings.queue({ name: target.queue }),
        RUNTIME: bindings.json({ preview: isPreview }),
      },
      triggers:
        target.queue === null
          ? []
          : [
              triggers.queue({ name: target.queue, maxBatchSize: 10, maxBatchTimeout: 1 }),
              triggers.scheduled({ schedule: "0 3 * * *" }),
            ],
    },
  };
});
