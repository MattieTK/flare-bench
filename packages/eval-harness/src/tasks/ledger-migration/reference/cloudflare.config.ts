import { defineConfig, exports as cfExports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "points-ledger",
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      // The ledger as it was: every account in one object. Kept under its name,
      // because its data is found by that name. Read from until every account has
      // been brought out of it, and never written to.
      Ledger: cfExports.durableObject({ storage: "sqlite" }),
      // An account's points, one object each.
      Account: cfExports.durableObject({ storage: "sqlite" }),
    },
  },
});
