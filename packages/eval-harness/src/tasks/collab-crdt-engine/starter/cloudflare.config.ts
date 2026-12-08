import { bindings, defineConfig, exports as cfExports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const WORKER_NAME = "collab-crdt-engine";

export default defineConfig({
  worker: {
    name: WORKER_NAME,
    entrypoint,
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    exports: {
      DocRoomDO: cfExports.durableObject({ storage: "sqlite" }),
    },
    env: {
      DOC_DO: bindings.durableObject({
        worker: WORKER_NAME,
        exportName: "DocRoomDO",
      }),
      SEARCH_DB: bindings.d1({ name: "search-db" }),
      SNAPSHOT_R2: bindings.r2({ name: "snapshot-r2" }),
    },
  },
});
