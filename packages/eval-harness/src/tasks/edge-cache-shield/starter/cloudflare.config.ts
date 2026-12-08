import { bindings, defineConfig, exports as cfExports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const WORKER_NAME = "edge-cache-shield";

export default defineConfig({
  worker: {
    name: WORKER_NAME,
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      OriginShieldDO: cfExports.durableObject({ storage: "sqlite" }),
    },
    env: {
      SHIELD_DO: bindings.durableObject({
        worker: WORKER_NAME,
        exportName: "OriginShieldDO",
      }),
      RESERVE_R2: bindings.r2({ name: "reserve-r2" }),
      BREAKER_KV: bindings.kv(),
    },
  },
});
