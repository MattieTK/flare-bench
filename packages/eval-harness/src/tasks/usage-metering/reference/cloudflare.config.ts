import { defineConfig, exports as cfExports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "usage-metering",
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      // The whole ledger is one object, reached through ctx.exports. At this
      // task's scale it sees about 13 requests a second.
      UsageLedger: cfExports.durableObject({ storage: "sqlite" }),
    },
  },
});
