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
      // The old single object. It still holds every account written before the
      // per-account split; it is only read now, once per account, to hand its
      // data over to that account's own object. Its name must not change.
      Ledger: cfExports.durableObject({ storage: "sqlite" }),
      // One object per account: the account's balance, entries and repeat detection.
      Account: cfExports.durableObject({ storage: "sqlite" }),
    },
  },
});
