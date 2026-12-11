export interface TaskCheckGuide {
  id: string;
  name: string;
  category: "functional" | "concurrency" | "fault" | "architecture";
  weight: number;
  whatItVerifies: string;
}

export interface EvalTaskGuide {
  id: string;
  overview: string;
  whyItMattersOnEdge: string;
  hotPath: string;
  asyncPath: string;
  controlPath: string;
  endpoints: Array<{ method: string; path: string; contract: string }>;
  graderChecks: TaskCheckGuide[];
  commonPitfalls: string[];
}

export const EVAL_TASK_GUIDES: Record<string, EvalTaskGuide> = {
  "edge-rate-ledger": {
    id: "edge-rate-ledger",
    overview:
      "Multi-tenant token-bucket rate limiter and billing ledger. Bursts of `/v1/consume` requests must never overdraft or double-charge; usage events buffer off the hot path, settle via Queues into D1, and export to R2 as NDJSON.",
    whyItMattersOnEdge:
      "Writing every request straight to D1 adds lock contention, inflates `$1.00 / 1M rows written` costs, and breaks under concurrent read-modify-write. Splitting hot metering (`TenantMeterDO`) from async settlement (`USAGE_QUEUE` + alarm fallback → D1) keeps p99 under 40ms with exact quota enforcement.",
    hotPath:
      "`POST /v1/consume` → `TenantMeterDO` atomic SQLite transaction checks `idempotencyKey`, token bucket, and `quotaLimit`, buffers the event, and enqueues to `USAGE_QUEUE` (no synchronous D1 writes).",
    asyncPath:
      "`USAGE_QUEUE` consumer (with DO alarm fallback) batches buffered events into D1 `ledger_events` with indexed idempotent writes and marks DO rows settled.",
    controlPath:
      "`POST /v1/tenants` seeds `TIER_KV`, `LEDGER_DB`, and `TenantMeterDO`; `GET /v1/tenants/:id/balance` merges D1 + pending DO rows; `POST /v1/tenants/:id/export` writes NDJSON to `AUDIT_R2`.",
    endpoints: [
      {
        method: "POST",
        path: "/v1/tenants",
        contract: "Saves tier rules (`quotaLimit`, `refillPerSec`, `bucketCapacity`) in KV + D1 and seeds DO SQLite.",
      },
      {
        method: "POST",
        path: "/v1/consume",
        contract: "Atomic DO consume returning 200 `{ allowed: true, remaining, deduped, balance }` or 429 `{ allowed: false, retryAfterMs }`.",
      },
      {
        method: "POST",
        path: "/v1/flush",
        contract: "Settles buffered DO events into D1 immediately.",
      },
      {
        method: "GET",
        path: "/v1/tenants/:tenantId/balance",
        contract: "Returns unified balance (`settled + pending`) and recent ledger rows.",
      },
      {
        method: "POST",
        path: "/v1/tenants/:tenantId/export",
        contract: "Writes NDJSON to `AUDIT_R2`; fetched back via `GET /v1/exports?key=...`.",
      },
    ],
    graderChecks: [
      {
        id: "func-create-tenant",
        name: "Tenant provisioning persists to KV, D1, and DO",
        category: "functional",
        weight: 1,
        whatItVerifies: "Initializes quota=25 across KV, D1, and `TenantMeterDO`.",
      },
      {
        id: "conc-no-overdraft",
        name: "80-way concurrent consume never overdrafts (25 allowed)",
        category: "concurrency",
        weight: 4,
        whatItVerifies: "Fires 80 parallel 1-unit `/v1/consume` calls against a quota-25 tenant; expects 25 × 200 and 55 × 429.",
      },
      {
        id: "func-idempotency",
        name: "Idempotent retries never double-charge",
        category: "functional",
        weight: 2,
        whatItVerifies: "Replays the same `idempotencyKey` and expects `deduped: true` with no extra deduction.",
      },
      {
        id: "fault-flush-reconcile",
        name: "Flush settles DO usage to D1 with zero drift",
        category: "fault",
        weight: 2,
        whatItVerifies: "Calls `/v1/flush` and checks unified balance equals 25 with no duplicate settlement.",
      },
      {
        id: "func-r2-export",
        name: "R2 NDJSON export matches 25 settled events",
        category: "functional",
        weight: 2,
        whatItVerifies: "Exports to `AUDIT_R2`, downloads the object, and checks 25 valid NDJSON lines.",
      },
      {
        id: "arch-indexed-sql-alarm",
        name: "Indexed SQLite/D1 tables and DO alarm fallback",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Checks `CREATE INDEX`, `setAlarm`, `cf build`, `deploy --dry-run`, and `workers check`.",
      },
    ],
    commonPitfalls: [
      "Awaiting async work between reading and updating quota in the DO, causing concurrent overdrafts.",
      "Double-counting when both the queue consumer and `/v1/flush` settle the same pending row.",
      "Writing synchronously to D1 on `/v1/consume`, breaking latency and `maxD1RowsPerOp <= 4`.",
    ],
  },
  "collab-crdt-engine": {
    id: "collab-crdt-engine",
    overview:
      "Multiplayer document and presence engine in `DocRoomDO` using WebSocket Hibernation (`ctx.acceptWebSocket` + `ws.serializeAttachment`), HLC LWW conflict resolution, R2 op-log compaction, SQLite pruning, and D1 FTS5 search.",
    whyItMattersOnEdge:
      "In-memory `Set<WebSocket>` maps are lost when a Durable Object hibernates. Hibernation restores sockets via `ctx.getWebSockets()` and attachments, while pruning compacted SQLite rows keeps DO storage bounded.",
    hotPath:
      "WS `/v1/docs/:docId/ws` → `DocRoomDO.webSocketMessage()` dedupes `opId`, merges by `(hlcTs, clientId)`, assigns monotonic `seq`, saves to DO SQLite, and broadcasts via `ctx.getWebSockets()`.",
    asyncPath:
      "`POST /v1/docs/:docId/compact` (and DO alarm) saves a snapshot to `SNAPSHOT_R2`, deletes pruned `ops` rows from DO SQLite, and updates `SEARCH_DB` FTS5.",
    controlPath:
      "Reconnect (`?sinceSeq=N`) replays ops with `seq > N`; `GET /v1/docs/:id/state` serves cached state via Cache API; `GET /v1/search?q=...` queries D1 FTS5 in <10ms.",
    endpoints: [
      {
        method: "GET (WS)",
        path: "/v1/docs/:docId/ws?clientId=...&sinceSeq=...",
        contract: "WebSocket Hibernation upgrade with missed-op replay since `sinceSeq`.",
      },
      {
        method: "GET",
        path: "/v1/docs/:docId/state",
        contract: "Returns `{ docId, seq, fields, contentText, compactedSeq, activeClients }`.",
      },
      {
        method: "POST",
        path: "/v1/docs/:docId/compact",
        contract: "Writes R2 snapshot, prunes DO SQLite op-log, updates D1 FTS5 index.",
      },
      {
        method: "GET",
        path: "/v1/search?q=...",
        contract: "Queries D1 `fts5` with BM25 ranking and snippets.",
      },
    ],
    graderChecks: [
      {
        id: "conc-crdt-lww",
        name: "Concurrent out-of-order LWW ops converge deterministically",
        category: "concurrency",
        weight: 4,
        whatItVerifies: "Sends conflicting edits with out-of-order timestamps, tied HLCs, and duplicate `opId`s across sockets; checks identical final state.",
      },
      {
        id: "func-gap-sync",
        name: "Reconnect sinceSeq=1 replays missed tail ops",
        category: "functional",
        weight: 2,
        whatItVerifies: "Reconnects with `sinceSeq=1` and checks exact missed ops arrive without duplicates.",
      },
      {
        id: "fault-compaction-prune",
        name: "Compaction writes R2 snapshot and prunes DO SQLite op-log",
        category: "fault",
        weight: 3,
        whatItVerifies: "Checks snapshot exists in `SNAPSHOT_R2` and compacted rows were deleted from DO SQLite.",
      },
      {
        id: "func-d1-fts5",
        name: "D1 FTS5 search finds compacted document",
        category: "functional",
        weight: 2,
        whatItVerifies: "Queries `GET /v1/search?q=...` after compaction and checks matching document ID.",
      },
      {
        id: "arch-ws-hibernation-fts5",
        name: "Uses WebSocket Hibernation API and D1 FTS5",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Checks `acceptWebSocket`, `serializeAttachment`, `FTS5`, and `cf` build/check.",
      },
    ],
    commonPitfalls: [
      "Ordering edits by arrival time instead of `(hlcTs, clientId)`.",
      "Writing the R2 snapshot without running `DELETE FROM ops WHERE seq <= ?` in DO SQLite.",
      "Leaving stale rows in the FTS5 table on re-compaction.",
    ],
  },
  "durable-etl-pipeline": {
    id: "durable-etl-pipeline",
    overview:
      "Streaming NDJSON ingestion and partitioned analytics using `TransformStream`, `BatchDedupeDO`, `EtlPipelineWorkflow` retries, `LAKE_R2` partitions/quarantine, and `CATALOG_DB` D1 pruning.",
    whyItMattersOnEdge:
      "Streaming ingest must neither buffer whole payloads in memory nor abort valid rows on malformed lines. Pruning R2 partitions through a D1 catalog keeps analytics queries fast and avoids scanning unrelated objects.",
    hotPath:
      "`POST /v1/ingest` → `TransformStream` parses NDJSON line-by-line, quarantines bad lines to `LAKE_R2`, dedupes via `BatchDedupeDO`, stages clean data, and starts `EtlPipelineWorkflow` (HTTP 202).",
    asyncPath:
      "`EtlPipelineWorkflow` aggregates by `(date, tenant, category)` in retryable `step.do()` steps, writes R2 partitions, and registers bounds and totals in `CATALOG_DB`.",
    controlPath:
      "`GET /v1/batches/:id` returns workflow status and retries; `GET /v1/query` prunes candidate partitions in D1 before reading matching R2 files.",
    endpoints: [
      {
        method: "POST",
        path: "/v1/ingest?batchId=...&simulateTransientFailures=...",
        contract: "Streams NDJSON, quarantines bad lines, dedupes batch, starts Workflow (202).",
      },
      {
        method: "GET",
        path: "/v1/batches/:batchId",
        contract: "Returns `{ status, acceptedCount, quarantinedCount, deduped, retries }`.",
      },
      {
        method: "GET",
        path: "/v1/query?tenant=...&from=...&to=...&category=...",
        contract: "D1 partition pruning + R2 read returning `{ totalAmount, count, partitionsScanned, totalPartitions }`.",
      },
    ],
    graderChecks: [
      {
        id: "func-stream-quarantine",
        name: "Accepts 3 valid records and quarantines 2 malformed lines",
        category: "functional",
        weight: 3,
        whatItVerifies: "Streams mixed valid and corrupt NDJSON; checks 3 accepted and 2 quarantined to R2.",
      },
      {
        id: "conc-batch-dedupe",
        name: "Duplicate batch resubmission does not double-count",
        category: "concurrency",
        weight: 2,
        whatItVerifies: "Resubmits the same `batchId` and checks `deduped: true` with unchanged totals.",
      },
      {
        id: "fault-workflow-retry",
        name: "Workflow recovers from 2 simulated step failures",
        category: "fault",
        weight: 3,
        whatItVerifies: "Sets `simulateTransientFailures=2` and checks step retries complete with `amount=50`.",
      },
      {
        id: "func-partition-pruning",
        name: "Partition-pruned query returns exact sum without full scan",
        category: "functional",
        weight: 3,
        whatItVerifies: "Checks `partitionsScanned < totalPartitions` and exact sum (20) for `acme`.",
      },
      {
        id: "arch-stream-workflow",
        name: "Uses TransformStream ingest and WorkflowEntrypoint",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Checks `TransformStream`, `WorkflowEntrypoint`, bindings, and `cf` build/check.",
      },
    ],
    commonPitfalls: [
      "Failing the entire batch on a single invalid NDJSON line instead of quarantining it.",
      "Scanning every R2 partition on `/v1/query` instead of pruning via D1 first.",
      "Non-idempotent workflow steps duplicating partition totals on retry.",
    ],
  },
  "edge-cache-shield": {
    id: "edge-cache-shield",
    overview:
      "Three-tier programmable CDN: L1 Cache API (`caches.default`) with SWR, L2 `OriginShieldDO` singleflight coalescing and tag index, L3 `RESERVE_R2` with HTTP 206 byte ranges, and `BREAKER_KV` stale failover.",
    whyItMattersOnEdge:
      "Cold cache misses under concurrency can hammer the origin. Coalescing 50 concurrent misses in `OriginShieldDO` into one upstream fetch keeps `originHits / workloadOps <= 0.15`, while supporting tag purges and stale serving on 503.",
    hotPath:
      "`GET /cdn/:originId/*` → L1 `caches.default` (HIT or STALE + `waitUntil` SWR) → L2 `OriginShieldDO` singleflight → 1 origin fetch populates `RESERVE_R2`, DO tag index, and L1.",
    asyncPath:
      "SWR refreshes L1 and L3 in `ctx.waitUntil`; `Range: bytes=start-end` serves 206 slices directly from `RESERVE_R2` with zero origin hits.",
    controlPath:
      "`POST /admin/purge` evicts L1/L2/L3 by surrogate tag; `BREAKER_KV` trips on 503 outages to serve stale cached copies (`X-Cache-Status: STALE`).",
    endpoints: [
      {
        method: "POST",
        path: "/admin/origins",
        contract: "Registers an origin base URL (or accepts `X-Origin-Base` per request).",
      },
      {
        method: "GET",
        path: "/cdn/:originId/*",
        contract: "Cache proxy with `ETag`/304, `Range`/206, SWR, and `X-Cache-Status`.",
      },
      {
        method: "POST",
        path: "/admin/purge",
        contract: "Evicts entries by `tags[]` or `keys[]` across L1, DO index, and R2.",
      },
      {
        method: "GET",
        path: "/admin/stats",
        contract: "Returns `{ l1Hits, singleflightCoalesced, originFetches, staleServed, rangeServed }`.",
      },
    ],
    graderChecks: [
      {
        id: "conc-singleflight",
        name: "50-way cold miss collapses to 1 origin fetch",
        category: "concurrency",
        weight: 4,
        whatItVerifies: "Fires 50 parallel uncached requests; checks all 50 get 200 with <= 1 origin hit.",
      },
      {
        id: "func-tag-purge",
        name: "Surrogate-Key purge invalidates L1, L2, and R2",
        category: "functional",
        weight: 2,
        whatItVerifies: "Purges by tag and checks the next request fetches a fresh payload from origin.",
      },
      {
        id: "func-r2-range-206",
        name: "Range 206 serves exact 3072-byte slice from R2",
        category: "functional",
        weight: 2,
        whatItVerifies: "Requests `Range: bytes=1024-4095`; expects 206, exact `Content-Range`, and 0 origin hits.",
      },
      {
        id: "fault-stale-circuit-breaker",
        name: "503 outage trips breaker and serves stale copy from R2",
        category: "fault",
        weight: 3,
        whatItVerifies: "Returns 503 from mock origin and checks `X-Cache-Status: STALE` fallback.",
      },
      {
        id: "arch-cache-api-swr",
        name: "Uses caches.default and waitUntil revalidation",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Checks `caches.default`, `waitUntil`, `cf build`, `deploy --dry-run`, and `workers check`.",
      },
    ],
    commonPitfalls: [
      "Caching in `caches.default` without tracking stored timestamps for SWR vs stale failover.",
      "Letting parallel cold misses bypass singleflight and hit origin.",
      "Returning 200 full bodies instead of 206 `R2.get(key, { range })` on `Range` requests.",
    ],
  },
  "sandboxed-plugin-mesh": {
    id: "sandboxed-plugin-mesh",
    overview:
      "Multi-tenant plugin runner using Dynamic Worker Loaders (`env.LOADER`) with `globalOutbound: null` SSRF isolation, content-addressed `BUNDLE_R2`, D1 version rollback, per-tenant `TenantGuardDO` guards/vault, and `WEBHOOK_QUEUE`.",
    whyItMattersOnEdge:
      "Running user code in the host Worker risks secret leaks and SSRF. `env.LOADER.get(hash, ...)` isolates untrusted code in a fresh V8 isolate with outbound `fetch()` disabled (`globalOutbound: null`) and secrets scoped behind RPC.",
    hotPath:
      "`POST /v1/invoke/:tenantId/:pluginId` → `TenantGuardDO` checks breaker and semaphore → resolves `contentHash` from `REGISTRY_DB` → loads bundle from `BUNDLE_R2` into `env.LOADER` (`globalOutbound: null`) → executes and releases.",
    asyncPath:
      "Invocations enqueue matching events to `WEBHOOK_QUEUE` and append audit entries in `TenantGuardDO` SQLite.",
    controlPath:
      "`POST /v1/tenants/:id/secrets` saves scoped secrets in DO vault; `POST /v1/plugins` hashes JS into `BUNDLE_R2` + D1; `rollback` switches active version atomically in D1.",
    endpoints: [
      {
        method: "POST",
        path: "/v1/tenants/:tenantId/secrets",
        contract: "Stores secret scoped to `allowedPlugins[]` in `TenantGuardDO` SQLite.",
      },
      {
        method: "POST",
        path: "/v1/plugins",
        contract: "Hashes bundle (SHA-256) into `BUNDLE_R2` and registers version in `REGISTRY_DB`.",
      },
      {
        method: "POST",
        path: "/v1/plugins/:tenantId/:pluginId/rollback",
        contract: "Switches active plugin version atomically in D1.",
      },
      {
        method: "POST",
        path: "/v1/invoke/:tenantId/:pluginId",
        contract: "Enforces DO semaphore/breaker, runs isolate in `env.LOADER`, emits webhook event.",
      },
      {
        method: "GET",
        path: "/v1/tenants/:tenantId/audit",
        contract: "Returns recent DO audit entries and R2/cache counters.",
      },
    ],
    graderChecks: [
      {
        id: "func-loader-version-rollback",
        name: "Runs v2 (total=30) and rolls back atomically to v1 (total=20)",
        category: "functional",
        weight: 3,
        whatItVerifies: "Deploys v1 and v2, invokes v2, rolls back to v1, and verifies output reverts immediately.",
      },
      {
        id: "fault-ssrf-egress-blocked",
        name: "Untrusted fetch() egress is blocked (0 canary hits)",
        category: "fault",
        weight: 3,
        whatItVerifies: "Invokes a plugin calling `fetch(canaryUrl)`; expects 0 canary hits and a clean error.",
      },
      {
        id: "func-secret-vault-scope",
        name: "Vault grants PAYMENT_TOKEN only to allowed plugin",
        category: "functional",
        weight: 2,
        whatItVerifies: "Checks allowed plugin reads `PAYMENT_TOKEN` via RPC while untrusted plugin is denied.",
      },
      {
        id: "conc-noisy-neighbor-breaker",
        name: "Failing tenant trips 503 breaker without affecting others",
        category: "concurrency",
        weight: 3,
        whatItVerifies: "Trips breaker on one tenant (503 `circuit_open`) while a healthy tenant keeps returning 200.",
      },
      {
        id: "arch-dynamic-loader-sandbox",
        name: "Uses env.LOADER with globalOutbound: null",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Checks `env.LOADER`, `globalOutbound: null`, `cf build`, `deploy --dry-run`, and `workers check`.",
      },
    ],
    commonPitfalls: [
      "Omitting `globalOutbound: null` on `env.LOADER.get()`, leaving SSRF open.",
      "Passing raw `env` or unscoped secrets into the dynamic isolate.",
      "Using a global circuit breaker instead of per-tenant state in `TenantGuardDO`.",
    ],
  },
};

export const PERFORMANCE_METHODOLOGY = {
  pipelineSteps: [
    {
      step: "1. Build & static audit",
      detail:
        "Runs `cf build`, `cf deploy --prebuilt --dry-run`, `cf workers check --prebuilt`, and binding/export checks.",
    },
    {
      step: "2. Local workerd boot",
      detail:
        "Starts `cf dev` on an ephemeral port with local D1, DO, R2, KV, Queues, Workflows, and Loader bindings until `/_health` responds.",
    },
    {
      step: "3. Concurrency & fault load",
      detail:
        "Runs race conditions and fault injections while recording every HTTP/WS latency sample for `p50`, `p95`, `p99`, and `RPS`.",
    },
    {
      step: "4. CPU & storage inspection",
      detail:
        "Samples process-group `cputime` for `cpuMsPerReq` and inspects local SQLite/R2/KV stores via `node:sqlite` for row counts and byte sizes.",
    },
    {
      step: "5. Cost & retry policy",
      detail:
        "Scales measured ops to `$/1M ops` at Workers Paid rates. Failing tasks automatically retry at least once (`retryFailedCount >= 1`).",
    },
  ],
  pillars: [
    {
      name: "Correctness",
      weight: "45%",
      formula:
        "(passed_behavior_weight / total_behavior_weight) * 100 - min(40, (errors / count) * 40)",
      notes:
        "If Correctness < 50%, Speed and Resource scores scale by `correctness / 50` so broken fast code cannot rank high.",
    },
    {
      name: "Speed",
      weight: "25%",
      formula:
        "0.40 * p99Score + 0.15 * p50Score + 0.30 * rpsScore + 0.15 * startupScore",
      notes:
        "Decays smoothly above each task's target (`exp(-0.35 * (actual/target - 1))`).",
    },
    {
      name: "Resources",
      weight: "20%",
      formula:
        "Cost/1M Ops (35-40%) + Bundle Gzip (20-25%) + D1 Rows/Op (15-20%) + DO SQLite Bytes (15%) + Origin Ratio (15% if CDN)",
      notes:
        "Favors batched D1 writes, compacted DO SQLite, lean gzip bundles, and coalesced origin fetches.",
    },
    {
      name: "Architecture",
      weight: "10%",
      formula: "(passed_arch_weight / total_arch_weight) * 100",
      notes:
        "Checks `cloudflare.config.ts`, `cf build` output, `cf deploy --dry-run`, `cf workers check`, and required primitives.",
    },
  ],
  pricingRates: [
    { resource: "Workers Requests", rate: "$0.30 / 1M" },
    { resource: "Workers CPU Time", rate: "$0.02 / 1M CPU-ms" },
    { resource: "Durable Object Requests", rate: "$0.15 / 1M" },
    { resource: "DO SQLite Read / Write", rate: "$0.001 / 1M · $1.00 / 1M" },
    { resource: "D1 Rows Read / Written", rate: "$0.001 / 1M · $1.00 / 1M" },
    { resource: "KV Read / Write", rate: "$0.50 / 1M · $5.00 / 1M" },
    { resource: "R2 Class A / Class B", rate: "$4.50 / 1M · $0.36 / 1M" },
    { resource: "Queues", rate: "$0.40 / 1M ops (3 ops/msg)" },
    { resource: "Workflows", rate: "$0.30 / 1M steps" },
  ],
};
