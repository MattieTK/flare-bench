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
      "A multi-tenant usage metering, token-bucket rate limiter, and immutable billing ledger built across five Cloudflare primitives. Clients send bursts of `/v1/consume` requests that must be linearized atomically without overdraft or double-charging, while high-frequency usage events are buffered off the critical path and settled via Cloudflare Queues into an indexed D1 SQLite billing ledger and exported to R2 as NDJSON.",
    whyItMattersOnEdge:
      "Naively writing every API request straight to D1 creates row-lock contention, inflates `$1.00 / 1M rows written` billing costs, and fails read-modify-write races under concurrency. Splitting the hot path (single-writer `TenantMeterDO` SQLite) from async settlement (`USAGE_QUEUE` + DO Alarm fallback → D1) achieves sub-40ms p99, exact concurrency safety, and low unit cost.",
    hotPath:
      "POST /v1/consume -> Worker routes by tenantId to TenantMeterDO -> Atomic DO SQLite transaction checks idempotencyKey + token bucket refill + quotaLimit -> buffers pending event & enqueues batch to USAGE_QUEUE (0 synchronous D1 writes on hot path).",
    asyncPath:
      "USAGE_QUEUE consumer (or DO Alarm fallback) batches buffered usage records into D1 `ledger_events` via idempotent writes & `CREATE INDEX`, marking DO pending rows settled.",
    controlPath:
      "POST /v1/tenants writes tier metadata to TIER_KV + LEDGER_DB + initializes TenantMeterDO; GET /v1/tenants/:id/balance merges D1 settled total + DO un-flushed delta; POST /v1/tenants/:id/export writes NDJSON snapshot to AUDIT_R2.",
    endpoints: [
      {
        method: "POST",
        path: "/v1/tenants",
        contract: "Persists tier rules (`quotaLimit`, `refillPerSec`, `bucketCapacity`) in KV + D1 and seeds DO SQLite.",
      },
      {
        method: "POST",
        path: "/v1/consume",
        contract: "Atomic DO SQLite consume returning 200 `{ allowed: true, remaining, deduped, balance }` or 429 `{ allowed: false, retryAfterMs }`.",
      },
      {
        method: "POST",
        path: "/v1/flush",
        contract: "Triggers immediate settlement of DO buffered events to D1 via queue/batch write.",
      },
      {
        method: "GET",
        path: "/v1/tenants/:tenantId/balance",
        contract: "Returns authoritative unified balance (`settled + pending`) + recent ledger events.",
      },
      {
        method: "POST",
        path: "/v1/tenants/:tenantId/export",
        contract: "Writes NDJSON audit log to `AUDIT_R2`; streamed back via `GET /v1/exports?key=...`.",
      },
    ],
    graderChecks: [
      {
        id: "func-create-tenant",
        name: "Create tenant persists config to KV, D1, and TenantMeterDO",
        category: "functional",
        weight: 1,
        whatItVerifies: "Verifies initial tenant provisioning initializes quota=25 across KV, D1, and DO.",
      },
      {
        id: "conc-no-overdraft",
        name: "80-way concurrent consume never overdrafts quota (exactly 25 allowed)",
        category: "concurrency",
        weight: 4,
        whatItVerifies: "Fires 80 simultaneous 1-unit `/v1/consume` requests against a quota-25 tenant; asserts exactly 25 return 200 and 55 return 429.",
      },
      {
        id: "func-idempotency",
        name: "Idempotent consume deduplicates retries without double charging",
        category: "functional",
        weight: 2,
        whatItVerifies: "Replays identical `idempotencyKey` retries and asserts `deduped: true` with zero extra quota deducted.",
      },
      {
        id: "fault-flush-reconcile",
        name: "Flush settles all DO usage to D1 ledger with zero drift",
        category: "fault",
        weight: 2,
        whatItVerifies: "Calls `/v1/flush` and asserts unified balance equals exactly 25 with no duplicate queue settlement races.",
      },
      {
        id: "func-r2-export",
        name: "R2 NDJSON export writes and serves exact 25 settled events",
        category: "functional",
        weight: 2,
        whatItVerifies: "Triggers export to `AUDIT_R2`, downloads NDJSON object, and asserts 25 valid lines matching settled ledger rows.",
      },
      {
        id: "arch-indexed-sql-alarm",
        name: "Uses indexed SQLite/D1 tables & DO alarm flush fallback",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Static source audit checks `CREATE INDEX` and `setAlarm` plus `cf build`, `deploy --dry-run`, and `workers check`.",
      },
    ],
    commonPitfalls: [
      "Holding async `await` gaps inside DO quota check/update, allowing two concurrent requests to pass balance validation simultaneously.",
      "Double-counting when both queue consumer and `/v1/flush` settle the same `pending_events` row without marking `queued`/`settled` atomically.",
      "Performing synchronous D1 writes inside `/v1/consume`, blowing through latency SLA and `maxD1RowsPerOp <= 4`.",
    ],
  },
  "collab-crdt-engine": {
    id: "collab-crdt-engine",
    overview:
      "A real-time multiplayer document & cursor presence engine running inside `DocRoomDO` using Cloudflare's WebSocket Hibernation API (`ctx.acceptWebSocket` + `ws.serializeAttachment`), backed by Hybrid Logical Clock (HLC) LWW-Element-Map conflict resolution, op-log compaction to R2, SQLite pruning, and D1 FTS5 full-text search.",
    whyItMattersOnEdge:
      "Keeping in-memory `Set<WebSocket>` maps loses state when a Durable Object hibernates between messages. Proper Cloudflare WebSocket Hibernation restores sockets via `ctx.getWebSockets()` + attachments, while bounded DO SQLite pruning prevents unbounded object storage growth.",
    hotPath:
      "WebSocket `/v1/docs/:docId/ws` -> `DocRoomDO.webSocketMessage()` deduplicates `opId` -> deterministic LWW merge by `(hlcTs, clientId)` -> assigns monotonic `seq`, persists op in DO SQLite, broadcasts via `ctx.getWebSockets()`.",
    asyncPath:
      "`POST /v1/docs/:docId/compact` (and DO Alarm) writes full compacted snapshot JSON to `SNAPSHOT_R2`, deletes pruned `ops` rows from DO SQLite to reclaim storage, and updates `SEARCH_DB` FTS5 virtual table.",
    controlPath:
      "On reconnect (`?sinceSeq=N`), `DocRoomDO` replays exact ops with `seq > N` (or snapshot + tail); `GET /v1/docs/:id/state` serves canonical state with Cache API; `GET /v1/search?q=...` queries D1 FTS5 in <10ms.",
    endpoints: [
      {
        method: "GET (WS)",
        path: "/v1/docs/:docId/ws?clientId=...&sinceSeq=...",
        contract: "WebSocket Hibernation upgrade + missed-op gap replay since `sinceSeq`.",
      },
      {
        method: "GET",
        path: "/v1/docs/:docId/state",
        contract: "Returns `{ docId, seq, fields, contentText, compactedSeq, activeClients }`.",
      },
      {
        method: "POST",
        path: "/v1/docs/:docId/compact",
        contract: "Compacts DO SQLite op-log -> R2 snapshot, prunes SQLite rows, updates D1 FTS5 index.",
      },
      {
        method: "GET",
        path: "/v1/search?q=...",
        contract: "Queries D1 `fts5` index with BM25 ranking/snippets.",
      },
    ],
    graderChecks: [
      {
        id: "conc-crdt-lww",
        name: "Concurrent out-of-order LWW + tie-break + opId dedupe converge deterministically",
        category: "concurrency",
        weight: 4,
        whatItVerifies: "Connects concurrent sockets sending conflicting LWW fields with out-of-order timestamps, tied HLC clocks, and duplicate `opId`s; verifies identical convergence across clients.",
      },
      {
        id: "func-gap-sync",
        name: "Reconnect sinceSeq=1 replays exact missed tail operations",
        category: "functional",
        weight: 2,
        whatItVerifies: "Disconnects/reconnects with `sinceSeq=1` and verifies exact missed operation replay without duplicates.",
      },
      {
        id: "fault-compaction-prune",
        name: "Compaction saves snapshot to R2 and prunes DO SQLite op_log to 0",
        category: "fault",
        weight: 3,
        whatItVerifies: "Runs compaction and inspects DO/R2 state to prove snapshot exists in `SNAPSHOT_R2` AND SQLite op-log rows were genuinely deleted.",
      },
      {
        id: "func-d1-fts5",
        name: "D1 FTS5 full-text search finds compacted collaborative document",
        category: "functional",
        weight: 2,
        whatItVerifies: "Queries `GET /v1/search?q=...` after compaction and checks matching document ID in FTS5 results.",
      },
      {
        id: "arch-ws-hibernation-fts5",
        name: "Uses WebSocket Hibernation API & D1 FTS5",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Static audit verifies `acceptWebSocket`, `serializeAttachment`, and `FTS5` virtual table + `cf` build/check.",
      },
    ],
    commonPitfalls: [
      "Comparing only arrival order instead of `(hlcTs, clientId)` LWW deterministic ordering.",
      "Writing snapshot to R2 without executing `DELETE FROM ops WHERE seq <= ?` inside DO SQLite.",
      "Using FTS5 table without rebuilding/deleting stale rows cleanly on re-compaction.",
    ],
  },
  "durable-etl-pipeline": {
    id: "durable-etl-pipeline",
    overview:
      "A fault-tolerant streaming NDJSON ingestion and partitioned analytics pipeline combining `TransformStream` streaming validation, `BatchDedupeDO` idempotency, `EtlPipelineWorkflow` durable retries, `LAKE_R2` staged/partitioned/quarantine objects, and `CATALOG_DB` D1 partition pruning.",
    whyItMattersOnEdge:
      "Large ingestion streams must not be buffered blindly into huge in-memory arrays or allowed to poison valid records on bad lines. Furthermore, analytical queries over R2 data lakes are only fast and cheap when a D1 partition catalog prunes irrelevant objects before R2 reads.",
    hotPath:
      "POST /v1/ingest -> `TransformStream` validates NDJSON line-by-line -> malformed lines route to R2 `quarantine/<batchId>.ndjson` -> `BatchDedupeDO` checks `batchId + eventId` idempotency -> stages clean data in `LAKE_R2` and triggers `EtlPipelineWorkflow` (HTTP 202).",
    asyncPath:
      "`EtlPipelineWorkflow` aggregates clean records by `(date, tenant, category)` inside retryable `step.do()` stages (recovering from simulated transient step failures), writes R2 partitions, and registers min/max bounds & totals in `CATALOG_DB`.",
    controlPath:
      "`GET /v1/batches/:id` surfaces workflow/step retry status; `GET /v1/query` filters candidate partition keys in D1 first and reads only matching R2 partition files.",
    endpoints: [
      {
        method: "POST",
        path: "/v1/ingest?batchId=...&simulateTransientFailures=...",
        contract: "Streams NDJSON via `TransformStream`, quarantines bad lines, dedupes batch, launches Workflow -> 202.",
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
        name: "Streaming NDJSON ingest accepts 3 valid records and quarantines 2 poison pills",
        category: "functional",
        weight: 3,
        whatItVerifies: "Streams mixed valid JSONL + corrupt JSON/schema lines; verifies 3 accepted, 2 quarantined to R2 without failing the batch.",
      },
      {
        id: "conc-batch-dedupe",
        name: "Duplicate batch resubmission deduplicates cleanly with zero double count",
        category: "concurrency",
        weight: 2,
        whatItVerifies: "Resubmits the same `batchId` and checks `deduped: true` and unchanged aggregate totals.",
      },
      {
        id: "fault-workflow-retry",
        name: "Workflow automatically retries 2 simulated failures and completes ETL",
        category: "fault",
        weight: 3,
        whatItVerifies: "Injects `simulateTransientFailures=2`; verifies durable step retries recover and complete status with exact `amount=50`.",
      },
      {
        id: "func-partition-pruning",
        name: "Partition-pruned query returns exact acme sum (20) scanning fewer than total partitions",
        category: "functional",
        weight: 3,
        whatItVerifies: "Queries specific tenant/date range and checks `partitionsScanned < totalPartitions` and exact aggregated sum.",
      },
      {
        id: "arch-stream-workflow",
        name: "Uses TransformStream ingest & WorkflowEntrypoint steps",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Audits presence of `TransformStream`, `WorkflowEntrypoint`, bindings, and `cf` build/check.",
      },
    ],
    commonPitfalls: [
      "Aborting the entire stream on a single invalid NDJSON line instead of quarantining it.",
      "Scanning all R2 partition objects during `/v1/query` instead of pruning via D1 SQL predicates first.",
      "Non-idempotent Workflow step retries duplicating partition sums on retry.",
    ],
  },
  "edge-cache-shield": {
    id: "edge-cache-shield",
    overview:
      "A multi-tier programmable CDN & Origin Shield combining L1 Edge Cache API (`caches.default`) with Stale-While-Revalidate (`ctx.waitUntil`), L2 `OriginShieldDO` SQLite singleflight coalescing & surrogate-key index, L3 `RESERVE_R2` persistence supporting HTTP `206 Partial Content` byte-range slicing, and `BREAKER_KV` origin circuit breaking.",
    whyItMattersOnEdge:
      "Thundering herds on cold cache misses overwhelm origin servers and spike latency. Coalescing concurrent cold misses inside `OriginShieldDO` so 50 parallel client requests result in exactly ONE upstream fetch keeps `originHits / workloadOps <= 0.15` while enabling instant tag-based global purges and stale origin failover.",
    hotPath:
      "GET /cdn/:originId/* -> L1 `caches.default` (serves HIT or STALE + `waitUntil` SWR refresh) -> L2 miss enters `OriginShieldDO` singleflight promise map -> 1 upstream origin fetch fills L3 `RESERVE_R2`, DO surrogate-key index, and L1 Cache API.",
    asyncPath:
      "Stale-While-Revalidate refreshes L1 + L3 asynchronously in `ctx.waitUntil`; L3 supports direct `Range: bytes=start-end` R2 reads with 0 upstream hits.",
    controlPath:
      "`POST /admin/purge` looks up affected keys by surrogate tag in DO SQLite and evicts L1/L2/L3; `BREAKER_KV` + DO trip on 503 outage to serve cached copy with `Warning: 110 - \"Response is Stale\"` and `X-Cache-Status: STALE`.",
    endpoints: [
      {
        method: "POST",
        path: "/admin/origins",
        contract: "Registers origin base URL (or dynamically via `X-Origin-Base` header).",
      },
      {
        method: "GET",
        path: "/cdn/:originId/*",
        contract: "Multi-tier cache proxy supporting `ETag`/`304`, `Range`/`206`, SWR, and `X-Cache-Status` headers.",
      },
      {
        method: "POST",
        path: "/admin/purge",
        contract: "Evicts cache entries by surrogate `tags[]` or explicit `keys[]` across L1 + DO index + R2.",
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
        name: "50-way concurrent cold miss collapses into 1 origin fetch",
        category: "concurrency",
        weight: 4,
        whatItVerifies: "Fires 50 simultaneous requests to an uncached asset against an origin hit counter; asserts all 50 get 200 and origin received <= 1 hit.",
      },
      {
        id: "func-tag-purge",
        name: "Surrogate-Key tag purge immediately invalidates L1+L2+R2 cache",
        category: "functional",
        weight: 2,
        whatItVerifies: "Purges by Surrogate-Key tag and verifies next request misses cache and fetches fresh origin payload.",
      },
      {
        id: "func-r2-range-206",
        name: "HTTP Range 206 serves exact 3072-byte slice from R2 without origin hit",
        category: "functional",
        weight: 2,
        whatItVerifies: "Requests `Range: bytes=1024-4095`, asserts 206 Partial Content with exact `Content-Range` and zero origin hits.",
      },
      {
        id: "fault-stale-circuit-breaker",
        name: "503 origin outage triggers circuit breaker and serves stale copy from R2",
        category: "fault",
        weight: 3,
        whatItVerifies: "Switches mock origin to HTTP 503; asserts Worker trips breaker and serves stale cached payload with `X-Cache-Status: STALE`.",
      },
      {
        id: "arch-cache-api-swr",
        name: "Uses caches.default & waitUntil background revalidation",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Checks `caches.default` and `waitUntil` usage alongside `cf build`, `deploy --dry-run`, and `workers check`.",
      },
    ],
    commonPitfalls: [
      "Reusing `caches.default` across L1 without tracking `X-Stored-At` freshness timestamps for SWR vs expired failover.",
      "Allowing L1 cache writes to leak un-coalesced requests to origin before singleflight completes.",
      "Serving 200 whole body instead of 206 `R2.get(key, { range })` on HTTP `Range` headers.",
    ],
  },
  "sandboxed-plugin-mesh": {
    id: "sandboxed-plugin-mesh",
    overview:
      "A multi-tenant untrusted JavaScript plugin runner using Dynamic Worker Loaders (`env.LOADER`) to spin up ephemeral sandboxed isolates with `globalOutbound: null` SSRF isolation, content-addressed `BUNDLE_R2` storage, atomic D1 version rollback, `TenantGuardDO` per-tenant concurrency semaphores, circuit breakers, capability-scoped secret vault, and `WEBHOOK_QUEUE` event delivery.",
    whyItMattersOnEdge:
      "Executing arbitrary user code inside the host Worker leaks secrets and allows SSRF into private origins. Dynamic Worker Loaders (`env.LOADER.get(hash, ...)`) provide millisecond V8 isolate boundaries where outbound `fetch()` can be disabled at runtime (`globalOutbound: null`) and secrets stay strictly behind capability RPC.",
    hotPath:
      "POST /v1/invoke/:tenantId/:pluginId -> `TenantGuardDO` checks circuit breaker & acquires concurrency semaphore -> resolves active `contentHash` from `REGISTRY_DB` -> loads ESM bundle from `BUNDLE_R2` into `env.LOADER` (`globalOutbound: null`) -> runs plugin + releases semaphore.",
    asyncPath:
      "Successful invocations emit matching events to `WEBHOOK_QUEUE` for async fan-out delivery and append execution audit rows inside `TenantGuardDO` SQLite.",
    controlPath:
      "`POST /v1/tenants/:id/secrets` stores capability-scoped secrets in `TenantGuardDO` vault; `POST /v1/plugins` hashes JS (SHA-256) into `BUNDLE_R2` + `REGISTRY_DB`; `rollback` switches active version atomically in D1.",
    endpoints: [
      {
        method: "POST",
        path: "/v1/tenants/:tenantId/secrets",
        contract: "Stores secret key/value scoped to `allowedPlugins[]` inside `TenantGuardDO` SQLite.",
      },
      {
        method: "POST",
        path: "/v1/plugins",
        contract: "Computes SHA-256 `contentHash`, writes JS bundle to `BUNDLE_R2`, registers version in `REGISTRY_DB`.",
      },
      {
        method: "POST",
        path: "/v1/plugins/:tenantId/:pluginId/rollback",
        contract: "Atomically switches active plugin version in D1 (`REGISTRY_DB`).",
      },
      {
        method: "POST",
        path: "/v1/invoke/:tenantId/:pluginId",
        contract: "Checks DO semaphore/breaker, executes sandboxed isolate via `env.LOADER`, emits webhook queue.",
      },
      {
        method: "GET",
        path: "/v1/tenants/:tenantId/audit",
        contract: "Returns recent DO execution audit entries and R2/cache counters.",
      },
    ],
    graderChecks: [
      {
        id: "func-loader-version-rollback",
        name: "Dynamic Worker executes v2 (total=30) and atomically rolls back to v1 (total=20)",
        category: "functional",
        weight: 3,
        whatItVerifies: "Deploys plugin v1 (`total=20`), v2 (`total=30`), invokes v2, rolls back to v1, and verifies immediate execution rollback.",
      },
      {
        id: "fault-ssrf-egress-blocked",
        name: "Untrusted plugin fetch() egress blocked cleanly (0 canary hits)",
        category: "fault",
        weight: 3,
        whatItVerifies: "Runs an untrusted plugin attempting `fetch(canaryUrl)`; verifies 0 canary hits and blocked error returned cleanly.",
      },
      {
        id: "func-secret-vault-scope",
        name: "Capability vault grants PAYMENT_TOKEN only to trusted plugin and blocks untrusted",
        category: "functional",
        weight: 2,
        whatItVerifies: "Asserts trusted plugin receives allowed `PAYMENT_TOKEN` via capability RPC while untrusted plugins cannot read any vault keys.",
      },
      {
        id: "conc-noisy-neighbor-breaker",
        name: "Bad tenant trips circuit breaker (503) while good tenant stays healthy",
        category: "concurrency",
        weight: 3,
        whatItVerifies: "Triggers consecutive failures on a bad tenant until HTTP 503 `circuit_open`, while concurrently verifying a healthy tenant succeeds with 200.",
      },
      {
        id: "arch-dynamic-loader-sandbox",
        name: "Uses env.LOADER with globalOutbound: null sandboxing",
        category: "architecture",
        weight: 2,
        whatItVerifies: "Audits `env.LOADER` + `globalOutbound: null` usage alongside `cf build`, `deploy --dry-run`, and `workers check`.",
      },
    ],
    commonPitfalls: [
      "Forgetting `globalOutbound: null` on `env.LOADER.get()`, allowing SSRF egress from plugins.",
      "Passing entire `env` or raw secrets dict into the dynamic isolate instead of per-plugin capability checks.",
      "Using a global circuit breaker instead of keying breaker/semaphore state per tenant inside `TenantGuardDO`.",
    ],
  },
};

export const PERFORMANCE_METHODOLOGY = {
  pipelineSteps: [
    {
      step: "1. Workspace Stage & Architecture Audit",
      detail:
        "Runs `cf build`, `cf deploy --prebuilt --dry-run`, `cf workers check --prebuilt`, and AST/regex checks on required bindings, exports, and Cloudflare primitives.",
    },
    {
      step: "2. Isolated `workerd` Boot (`cf dev`)",
      detail:
        "Allocates an ephemeral loopback port, boots `cf dev` with local D1, DO, R2, KV, Queues, Workflows, and Dynamic Loader simulations, and polls `/_health` until ready.",
    },
    {
      step: "3. Behavioral, Concurrency & Fault Load",
      detail:
        "Executes task-specific race conditions (e.g. 80-way quota race, 50-way singleflight herd, WS convergence, fault injections) while recording every HTTP/WS latency sample for exact `p50`/`p95`/`p99`/`RPS` histograms.",
    },
    {
      step: "4. CPU Time & State Storage Inspection",
      detail:
        "Samples process-group `cputime` before/after workload (`ps -eo pgid=,cputime=`) to derive `cpuMsPerReq`, and opens persisted Miniflare v3 SQLite/R2/KV stores via `node:sqlite` (`SELECT COUNT(*)`) to measure actual D1/DO bytes & rows.",
    },
    {
      step: "5. Cost Normalization & Auto-Rerun Policy",
      detail:
        "Scales measured operations over `workloadOps` to `$/1M ops` using official Cloudflare Workers Paid pricing. Any non-passing task automatically reruns at least once (`retryFailedCount >= 1`).",
    },
  ],
  pillars: [
    {
      name: "Correctness & Concurrency",
      weight: "45%",
      formula:
        "(passed_behavior_weight / total_behavior_weight) * 100 - min(40, (errors / count) * 40)",
      notes:
        "Includes the anti-gaming gate: if Correctness < 50%, both Speed and Resource Efficiency sub-scores are multiplied by `correctness / 50` so broken fast implementations cannot rank high.",
    },
    {
      name: "Speed & Throughput",
      weight: "25%",
      formula:
        "0.40 * p99Score + 0.15 * p50Score + 0.30 * rpsScore + 0.15 * startupScore",
      notes:
        "Scored smoothly relative to each task's SLA targets via exponential decay above target (`exp(-0.35 * (actual/target - 1))`).",
    },
    {
      name: "Resource & Cost Efficiency",
      weight: "20%",
      formula:
        "Cost/1M Ops (35-40%) + Bundle Gzip (20-25%) + D1 Rows/Op (15-20%) + DO SQLite Bytes (15%) + Origin Ratio (15% if CDN)",
      notes:
        "Rewards keeping hot paths off D1, compacting DO SQLite, minimizing bundle gzip size, and coalescing origin misses.",
    },
    {
      name: "Architecture & Deployability",
      weight: "10%",
      formula: "(passed_arch_weight / total_arch_weight) * 100",
      notes:
        "Verifies `cloudflare.config.ts`, `cf build` Build Output v1, `cf deploy --dry-run`, `cf workers check`, and idiomatic primitive usage.",
    },
  ],
  pricingRates: [
    { resource: "Workers Requests", rate: "$0.30 / 1M requests" },
    { resource: "Workers CPU Time", rate: "$0.02 / 1M CPU-ms" },
    { resource: "Durable Object Requests", rate: "$0.15 / 1M requests" },
    { resource: "DO SQLite Read / Write", rate: "$0.001 / 1M read · $1.00 / 1M written" },
    { resource: "D1 Rows Read / Written", rate: "$0.001 / 1M read · $1.00 / 1M written" },
    { resource: "KV Read / Write", rate: "$0.50 / 1M read · $5.00 / 1M write" },
    { resource: "R2 Class A / Class B", rate: "$4.50 / 1M writes · $0.36 / 1M reads" },
    { resource: "Cloudflare Queues", rate: "$0.40 / 1M ops (3 ops/msg)" },
    { resource: "Cloudflare Workflows", rate: "$0.30 / 1M steps" },
  ],
};
