import { defineConfig, exports as cfExports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "flash-sale",
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      // A drop is one allocator and 64 shards, all reached through ctx.exports.
      // No object sees more than a few hundred requests a second at the peak.
      DropAllocator: cfExports.durableObject({ storage: "sqlite" }),
      DropShard: cfExports.durableObject({ storage: "sqlite" }),
    },
  },
});
