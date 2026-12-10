import { defineConfig, exports as cfExports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "points-awards",
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      // An account's points and the awards waiting for their time. One object per account.
      Account: cfExports.durableObject({ storage: "sqlite" }),
      // The awards that have been applied, in the order they were announced. One object.
      Feed: cfExports.durableObject({ storage: "sqlite" }),
    },
  },
});
