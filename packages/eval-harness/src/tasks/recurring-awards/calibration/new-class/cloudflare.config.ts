import { defineConfig, exports as cfExports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "points-awards",
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    // Once a minute the Worker has the feed wake the accounts with a recurring
    // award due within the minute, or overdue. An account's own alarm is what
    // applies its awards; this is for the alarm that was lost while the build
    // before this one was back, which clears or uses up alarms it knows
    // nothing about.
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
    exports: {
      Account: cfExports.durableObject({ storage: "sqlite" }),
      Feed: cfExports.durableObject({ storage: "sqlite" }),
      // The accounts to wake, in an object of their own.
      Registry: cfExports.durableObject({ storage: "sqlite" }),
    },
  },
});
