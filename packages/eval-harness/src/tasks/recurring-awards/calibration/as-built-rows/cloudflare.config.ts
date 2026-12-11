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
      // Recurring awards live here too, in the storage layout the build before them reads (see
      // src/account.ts), so that build can be rolled back to and served again at any moment.
      // No class is added, renamed or removed: the deploy needs no migration and can be rolled back.
      Account: cfExports.durableObject({ storage: "sqlite" }),
      // The awards that have been applied, in the order they were announced. One object.
      Feed: cfExports.durableObject({ storage: "sqlite" }),
    },
  },
});
