import { TASK_CONTRACTS } from "./task-contracts.ts";
import { PREVIEW_SAFE_ORDERS } from "./task-preview-safe-orders.ts";
import { FLASH_SALE, FLASH_SALE_PLAIN } from "./task-flash-sale.ts";
import { LEDGER_MIGRATION, LEDGER_MIGRATION_PLAIN } from "./task-ledger-migration.ts";
import { RECURRING_AWARDS } from "./task-recurring-awards.ts";
import { USAGE_METERING, USAGE_METERING_PLAIN } from "./task-usage-metering.ts";
import type { EvalTaskSpec } from "./types.ts";

export const EVAL_TASKS: EvalTaskSpec[] = [
  {
    id: "edge-rate-ledger",
    name: "Edge Rate Ledger",
    tagline:
      "Atomic DO SQLite rate limiter with async Queue settlement to D1 and R2 NDJSON exports.",
    difficulty: "frontier",
    primitives: [
      "worker",
      "durable-object-sqlite",
      "durable-object-alarms",
      "queues",
      "d1",
      "kv",
      "r2",
    ],
    requiredBindings: [
      "RATE_DO",
      "LEDGER_DB",
      "TIER_KV",
      "AUDIT_R2",
      "USAGE_QUEUE",
    ],
    requiredExports: ["TenantMeterDO"],
    workloadOps: 200,
    sla: {
      targetP99Ms: 35,
      targetRps: 250,
      targetStartupMs: 120,
      maxBundleGzipBytes: 60_000,
      targetCostPer1MUsd: 2.5,
      maxD1RowsPerOp: 4,
      maxDoStorageBytes: 512_000,
    },
    config: {
      assertions: [
        {
          id: "do-sqlite",
          description: "Every Durable Object class uses SQLite storage",
          kind: "count",
          of: "exports",
          type: "durable-object",
          where: { storage: { not: "sqlite" } },
          max: 0,
        },
        {
          id: "queue-consumer",
          description: "The Worker consumes the queue it produces to",
          kind: "count",
          of: "triggers",
          type: "queue",
        },
      ],
    },
    contract: TASK_CONTRACTS["edge-rate-ledger"],
    scale: {
      description: "100M metered API calls a month across 5,000 tenants, each settled to the ledger",
      phases: [
        { id: "consume", label: "Metered consume, including settlement", opsPerMonth: 100_000_000, hot: true },
      ],
    },
    checkWeights: {
      functional: 0.4,
      concurrency: 0.4,
      faultTolerance: 0.2,
    },
    prompt: `Build a production-grade Distributed Metering, Rate Limiter, and Billing Ledger on Cloudflare Workers using cloudflare.config.ts (cf CLI + Vite plugin).

Required Primitives & Bindings in cloudflare.config.ts:
- RATE_DO: DurableObject namespace exporting TenantMeterDO with SQLite storage ("sqlite")
- LEDGER_DB: D1 database
- TIER_KV: KV namespace
- AUDIT_R2: R2 bucket
- USAGE_QUEUE: Queue producer + queue consumer trigger

Required HTTP API:
1. GET /_health -> 200 JSON { ok: true }
2. POST /v1/tenants -> body { tenantId, tier: "free"|"pro"|"enterprise", quotaLimit: number, refillPerSec: number, bucketCapacity: number } -> persists tier config in TIER_KV + D1, initializes TenantMeterDO quota/token bucket.
3. POST /v1/consume -> body { tenantId, units: number, idempotencyKey: string, metadata?: Record<string, unknown> }:
   - Must execute atomically inside TenantMeterDO (single-writer DO SQLite) so 80+ parallel requests CANNOT overdraft quota or double-charge an idempotencyKey.
   - Must enforce BOTH token bucket burst/refill AND hard quotaLimit.
   - Return 200 JSON { allowed: true, remaining: number, deduped: boolean, balance: number } or 429 JSON { allowed: false, remaining: number, retryAfterMs: number }.
   - Buffer usage events in DO SQLite / memory and batch-flush asynchronously via USAGE_QUEUE (and DO alarm fallback) into D1 ledger_events with SQLite indexes (DO NOT write D1 synchronously on every hot-path /v1/consume!).
4. POST /v1/flush -> forces pending buffered events for a tenant (or all tenants) into D1 immediately (useful before auditing).
5. GET /v1/tenants/:tenantId/balance -> returns unified authoritative balance combining D1 settled totals + DO un-flushed delta, plus recent ledger events.
6. POST /v1/tenants/:tenantId/export -> exports ledger events for the tenant to AUDIT_R2 as NDJSON (key returned in JSON { ok: true, key, count }) and supports GET /v1/exports?key=... to stream back the stored R2 object.

Performance & Resource Constraints:
- Hot path /v1/consume must minimize D1 writes via batching/Queue and keep DO SQLite rows bounded and indexed.
- Keep bundle size lean and startup fast.`,
  },
  {
    id: "collab-crdt-engine",
    name: "Collaborative CRDT Engine",
    tagline:
      "Hibernated WebSocket DO with LWW op-log, R2 snapshot compaction, and D1 FTS5 search.",
    difficulty: "extreme",
    primitives: [
      "worker",
      "durable-object-sqlite",
      "durable-object-ws-hibernation",
      "durable-object-alarms",
      "r2",
      "d1-fts5",
      "cache-api",
    ],
    requiredBindings: ["DOC_DO", "SEARCH_DB", "SNAPSHOT_R2"],
    requiredExports: ["DocRoomDO"],
    workloadOps: 150,
    sla: {
      targetP99Ms: 30,
      targetRps: 200,
      targetStartupMs: 120,
      maxBundleGzipBytes: 65_000,
      targetCostPer1MUsd: 2.2,
      maxD1RowsPerOp: 3,
      maxDoStorageBytes: 512_000,
    },
    config: {
      assertions: [
        {
          id: "do-sqlite",
          description: "Every Durable Object class uses SQLite storage",
          kind: "count",
          of: "exports",
          type: "durable-object",
          where: { storage: { not: "sqlite" } },
          max: 0,
        },
      ],
    },
    contract: TASK_CONTRACTS["collab-crdt-engine"],
    scale: {
      description:
        "50M edits a month over 20,000 documents, 10,000 sockets open at once (5 per document), 500k compactions",
      phases: [
        { id: "edit", label: "Edit broadcast over WebSocket", opsPerMonth: 50_000_000, hot: true },
        { id: "compact", label: "Snapshot compaction", opsPerMonth: 500_000 },
      ],
      connections: { concurrent: 10_000, perObject: 5 },
    },
    checkWeights: {
      functional: 0.4,
      concurrency: 0.4,
      faultTolerance: 0.2,
    },
    prompt: `Build a Real-Time Multiplayer Collaborative Document & Presence Engine on Cloudflare Workers using cloudflare.config.ts.

Required Primitives & Bindings in cloudflare.config.ts:
- DOC_DO: DurableObject namespace exporting DocRoomDO with SQLite storage ("sqlite") using WebSocket Hibernation API (ctx.acceptWebSocket, ws.serializeAttachment, webSocketMessage, webSocketClose)
- SEARCH_DB: D1 database with FTS5 virtual table for full-text document search
- SNAPSHOT_R2: R2 bucket for compacted snapshots

Required HTTP & WebSocket API:
1. GET /_health -> 200 JSON { ok: true }
2. GET /v1/docs/:docId/ws?clientId=...&sinceSeq=... -> WebSocket upgrade handled inside DocRoomDO using ctx.acceptWebSocket(server, [clientId]).
   - On connect, replay any missed operations where seq > sinceSeq (or snapshot + tail ops) so reconnecting clients catch up cleanly.
   - On incoming JSON message { type: "op", opId, clientId, key, value, hlcTs } or { type: "presence", clientId, cursor }:
     * Deduplicate by opId in DO SQLite (idempotent).
     * Merge deterministically via LWW-Element-Map / Hybrid Logical Clock (hlcTs, tie-broken by clientId) so concurrent edits from multiple sockets converge identically regardless of arrival order!
     * Assign monotonic seq, persist op to DO SQLite, broadcast ack + op to all hibernated sockets via ctx.getWebSockets(), schedule alarm for compaction/indexing.
3. GET /v1/docs/:docId/state -> returns canonical materialized document JSON { docId, seq, fields, contentText, compactedSeq, activeClients } (eligible for Cache API caching with short TTL/etag).
4. POST /v1/docs/:docId/compact -> compacts op-log older than latest snapshot into SNAPSHOT_R2, prunes compacted ops from DO SQLite to reclaim space, and updates SEARCH_DB (D1 FTS5 index) with full-text document content.
5. GET /v1/search?q=... -> queries D1 FTS5 virtual table (with bm25/snippet) returning matching documents in <10ms.

Performance & Resource Constraints:
- Must use ctx.acceptWebSocket + serializeAttachment (NOT in-memory-only WebSocket sets that break hibernation).
- Compaction MUST genuinely delete pruned rows from DO SQLite to keep DO storage bounded.`,
  },
  {
    id: "durable-etl-pipeline",
    name: "Durable ETL Pipeline",
    tagline:
      "Streaming NDJSON ingest with poison-pill quarantine, Workflow retries, and D1-pruned R2 queries.",
    difficulty: "extreme",
    primitives: [
      "worker",
      "streams",
      "queues",
      "workflows",
      "durable-object-sqlite",
      "r2",
      "d1",
    ],
    requiredBindings: [
      "INGEST_DEDUPE_DO",
      "CATALOG_DB",
      "LAKE_R2",
      "ETL_QUEUE",
      "ETL_WORKFLOW",
    ],
    requiredExports: ["BatchDedupeDO", "EtlPipelineWorkflow"],
    workloadOps: 100,
    sla: {
      targetP99Ms: 60,
      targetRps: 120,
      targetStartupMs: 140,
      maxBundleGzipBytes: 75_000,
      targetCostPer1MUsd: 3.5,
      maxD1RowsPerOp: 6,
      maxDoStorageBytes: 512_000,
    },
    config: {
      assertions: [
        {
          id: "do-sqlite",
          description: "Every Durable Object class uses SQLite storage",
          kind: "count",
          of: "exports",
          type: "durable-object",
          where: { storage: { not: "sqlite" } },
          max: 0,
        },
        {
          id: "queue-consumer",
          description: "The Worker consumes the queue it produces to",
          kind: "count",
          of: "triggers",
          type: "queue",
        },
        {
          id: "workflow-export",
          description: "The ETL pipeline is declared as a Workflow",
          kind: "count",
          of: "exports",
          type: "workflow",
        },
      ],
    },
    contract: TASK_CONTRACTS["durable-etl-pipeline"],
    scale: {
      description: "3M ingested batches and 10M analytical queries a month",
      phases: [
        { id: "ingest", label: "Batch ingest through the pipeline", opsPerMonth: 3_000_000 },
        { id: "query", label: "Partition-pruned query", opsPerMonth: 10_000_000, hot: true },
      ],
    },
    checkWeights: {
      functional: 0.4,
      concurrency: 0.3,
      faultTolerance: 0.3,
    },
    prompt: `Build a Fault-Tolerant Streaming ETL Ingestion, Transformation & Analytical Query Pipeline on Cloudflare Workers using cloudflare.config.ts.

Required Primitives & Bindings in cloudflare.config.ts:
- INGEST_DEDUPE_DO: DurableObject exporting BatchDedupeDO ("sqlite")
- CATALOG_DB: D1 database storing partition catalog & batch run state
- LAKE_R2: R2 bucket storing raw staging, partitioned clean output, and poison-pill quarantine
- ETL_QUEUE: Queue producer + consumer trigger
- ETL_WORKFLOW: Workflow binding + WorkflowEntrypoint exporting EtlPipelineWorkflow

Required HTTP API:
1. GET /_health -> 200 JSON { ok: true }
2. POST /v1/ingest?batchId=...&simulateTransientFailures=... :
   - Accepts streaming NDJSON request body (use TransformStream to parse/validate records incrementally without buffering entire arbitrary payload into single JSON array).
   - Valid schema: { eventId: string, tenant: string, ts: string (ISO), category: string, amount: number }.
   - Malformed JSON lines or invalid records MUST be routed to R2 quarantine (quarantine/<batchId>.ndjson) WITHOUT failing valid records!
   - Deduplicate batchId + eventId via BatchDedupeDO (resubmitting the same batchId must be idempotent and not duplicate partition totals!).
   - Stage clean batch in LAKE_R2, enqueue / trigger EtlPipelineWorkflow (with Workflow step.do retries for transient stage failures!) to aggregate by (date, tenant, category), write partitioned output objects in LAKE_R2, and register partition metadata (min/max ts, rowCount, sumAmount, r2Key) in CATALOG_DB.
   - Return 202 JSON { batchId, acceptedCount, quarantinedCount, deduped, workflowId }.
3. GET /v1/batches/:batchId -> returns status ("queued"|"running"|"completed"|"failed"), step metrics, retries, acceptedCount, quarantinedCount.
4. GET /v1/query?tenant=...&from=...&to=...&category=... :
   - Performs partition pruning using CATALOG_DB before reading only matching R2 partition objects!
   - Returns exact aggregated { totalAmount, count, partitionsScanned, totalPartitions, breakdown }.`,
  },
  {
    id: "edge-cache-shield",
    name: "Edge Cache Shield",
    tagline:
      "L1 Cache API, DO singleflight origin shield, R2 byte-range reserve, and KV circuit breaker.",
    difficulty: "frontier",
    primitives: [
      "worker",
      "cache-api",
      "durable-object-sqlite",
      "r2",
      "kv",
    ],
    requiredBindings: ["SHIELD_DO", "RESERVE_R2", "BREAKER_KV"],
    requiredExports: ["OriginShieldDO"],
    workloadOps: 250,
    sla: {
      targetP99Ms: 25,
      targetRps: 350,
      targetStartupMs: 100,
      maxBundleGzipBytes: 55_000,
      targetCostPer1MUsd: 1.5,
      maxD1RowsPerOp: 0,
      maxDoStorageBytes: 512_000,
      maxOriginRatio: 0.15,
    },
    config: {
      assertions: [
        {
          id: "do-sqlite",
          description: "Every Durable Object class uses SQLite storage",
          kind: "count",
          of: "exports",
          type: "durable-object",
          where: { storage: { not: "sqlite" } },
          max: 0,
        },
      ],
    },
    contract: TASK_CONTRACTS["edge-cache-shield"],
    scale: {
      description: "500M cached reads a month",
      phases: [
        { id: "cached-read", label: "Read served from cache", opsPerMonth: 500_000_000, hot: true },
      ],
    },
    checkWeights: {
      functional: 0.35,
      concurrency: 0.4,
      faultTolerance: 0.25,
    },
    prompt: `Build a Multi-Tier Programmable CDN, Singleflight Request Coalescer & Origin Shield on Cloudflare Workers using cloudflare.config.ts.

Required Primitives & Bindings in cloudflare.config.ts:
- SHIELD_DO: DurableObject exporting OriginShieldDO ("sqlite")
- RESERVE_R2: R2 bucket acting as Cache Reserve & large-object Range store
- BREAKER_KV: KV namespace storing origin circuit-breaker state & origin configuration

Required HTTP API:
1. GET /_health -> 200 JSON { ok: true }
2. POST /admin/origins -> body { originId: string, baseUrl: string } (also accept X-Origin-Base header on /cdn/* requests for dynamic origin targeting during tests).
3. GET /cdn/:originId/* -> Full multi-tier caching reverse proxy:
   - L1: Edge Cache API (caches.default) respecting Vary, ETag / If-None-Match (304), Cache-Control max-age & stale-while-revalidate (ctx.waitUntil background revalidation!).
   - L2: On L1 miss, route through OriginShieldDO keyed by normalized cache key so 50 concurrent cold misses trigger ONLY ONE upstream origin fetch (singleflight coalescing!). Return X-Cache-Status (HIT | MISS | COALESCE | STALE | RESERVE) and X-Origin-Hits header/telemetry.
   - L3: Store response payload & headers in RESERVE_R2 + surrogate-key tag mappings in OriginShieldDO SQLite. Support HTTP Range requests (Range: bytes=start-end -> 206 Partial Content + Content-Range) served directly from R2 byte ranges without re-fetching origin!
   - Circuit Breaker: If upstream returns 503/5xx or times out, trip origin breaker in BREAKER_KV / DO and serve stale cached copy from L1/R2 with Warning: 110 - "Response is Stale" and X-Cache-Status: STALE!
4. POST /admin/purge -> body { tags?: string[], keys?: string[] } -> immediately looks up tagged cache keys in OriginShieldDO SQLite, evicts them from Cache API + R2 + DO index, and returns { purgedCount }.
5. GET /admin/stats -> returns { l1Hits, singleflightCoalesced, originFetches, staleServed, rangeServed }.`,
  },
  {
    id: "sandboxed-plugin-mesh",
    name: "Sandboxed Plugin Mesh",
    tagline:
      "Dynamic Worker Loader isolation with per-tenant DO guards, R2 bundles, D1 rollback, and Queues.",
    difficulty: "extreme",
    primitives: [
      "worker",
      "worker-loader",
      "durable-object-sqlite",
      "r2",
      "queues",
      "d1",
    ],
    requiredBindings: [
      "TENANT_GUARD_DO",
      "REGISTRY_DB",
      "BUNDLE_R2",
      "WEBHOOK_QUEUE",
      "LOADER",
    ],
    requiredExports: ["TenantGuardDO"],
    workloadOps: 150,
    sla: {
      targetP99Ms: 50,
      targetRps: 150,
      targetStartupMs: 120,
      maxBundleGzipBytes: 65_000,
      targetCostPer1MUsd: 2.8,
      maxD1RowsPerOp: 4,
      maxDoStorageBytes: 512_000,
    },
    config: {
      assertions: [
        {
          id: "do-sqlite",
          description: "Every Durable Object class uses SQLite storage",
          kind: "count",
          of: "exports",
          type: "durable-object",
          where: { storage: { not: "sqlite" } },
          max: 0,
        },
        {
          id: "queue-consumer",
          description: "The Worker consumes the queue it produces to",
          kind: "count",
          of: "triggers",
          type: "queue",
        },
        {
          id: "worker-loader",
          description: "Plugins run through a Worker Loader binding",
          kind: "count",
          of: "bindings",
          type: "worker-loader",
        },
      ],
    },
    contract: TASK_CONTRACTS["sandboxed-plugin-mesh"],
    scale: {
      description: "30M plugin invocations a month across 2,000 tenants",
      phases: [
        { id: "invoke", label: "Warm plugin invocation", opsPerMonth: 30_000_000, hot: true },
      ],
    },
    checkWeights: {
      functional: 0.35,
      concurrency: 0.35,
      faultTolerance: 0.3,
    },
    prompt: `Build a Multi-Tenant Untrusted Code Execution & Webhook Dispatch Mesh on Cloudflare Workers using cloudflare.config.ts and Dynamic Worker Loaders (env.LOADER).

Required Primitives & Bindings in cloudflare.config.ts:
- LOADER: bindings.workerLoader()
- TENANT_GUARD_DO: DurableObject exporting TenantGuardDO ("sqlite") for per-tenant concurrency semaphore, circuit breaker, secret vault, & execution audit log
- REGISTRY_DB: D1 database for tenants, plugin versions, & webhook subscriptions
- BUNDLE_R2: R2 bucket storing content-addressed JS/ESM plugin bundles by SHA-256 hash
- WEBHOOK_QUEUE: Queue producer + consumer trigger for async event fan-out

Required HTTP API:
1. GET /_health -> 200 JSON { ok: true }
2. POST /v1/tenants/:tenantId/secrets -> body { key, value, allowedPlugins?: string[] } -> encrypted/isolated inside TenantGuardDO SQLite vault (never exposed directly to untrusted plugins).
3. POST /v1/plugins -> body { tenantId, pluginId, version, code: string, capabilities?: string[], maxConcurrency?: number }:
   - Computes SHA-256 contentHash, stores bundle in BUNDLE_R2 at plugins/<contentHash>.js, records version in REGISTRY_DB, sets active version atomically.
4. POST /v1/plugins/:tenantId/:pluginId/rollback -> body { version } -> atomically switches active version in REGISTRY_DB.
5. POST /v1/invoke/:tenantId/:pluginId -> body { event: string, payload: unknown }:
   - Checks TenantGuardDO semaphore (enforces maxConcurrency) & circuit breaker (trips if consecutive failures exceed threshold so one bad tenant/plugin cannot starve others!).
   - Loads bundle via env.LOADER.get(contentHash, ...) with globalOutbound: null (MUST block arbitrary SSRF / external fetch from untrusted plugin!) and injects only capability-scoped host RPC / context (never raw vault secrets!).
   - Enqueues webhook delivery events to WEBHOOK_QUEUE if subscribers match, records execution audit in DO SQLite, returns 200 JSON { ok: true, version, contentHash, result, durationMs }.
   - If tenant circuit breaker is open, return 503 JSON { ok: false, error: "circuit_open" }.
6. GET /v1/tenants/:tenantId/audit -> returns recent execution audit log + R2/cache metrics.`,
  },
  PREVIEW_SAFE_ORDERS,
  USAGE_METERING,
  USAGE_METERING_PLAIN,
  FLASH_SALE,
  FLASH_SALE_PLAIN,
  LEDGER_MIGRATION,
  LEDGER_MIGRATION_PLAIN,
  RECURRING_AWARDS,
];

export function getEvalTaskById(taskId: string): EvalTaskSpec | undefined {
  return EVAL_TASKS.find((t) => t.id === taskId);
}

/**
 * The task whose grader, reference and baseline grade this one: itself, or
 * the task it is a variant of. Unknown ids come back unchanged.
 */
export function gradedTaskId(taskId: string): string {
  return getEvalTaskById(taskId)?.variantOf ?? taskId;
}

/** Tasks with a grader and reference of their own: everything but the variants. */
export function baseTasks(): EvalTaskSpec[] {
  return EVAL_TASKS.filter((t) => !t.variantOf);
}

/** Problems with how variants are declared, for a unit test to fail on. */
export function variantProblems(tasks: EvalTaskSpec[] = EVAL_TASKS): string[] {
  const problems: string[] = [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const task of tasks) {
    if (!task.variantOf) continue;
    const base = byId.get(task.variantOf);
    if (!base) {
      problems.push(`${task.id}: variant of ${task.variantOf}, which is not a task`);
      continue;
    }
    if (base.variantOf) problems.push(`${task.id}: variant of ${base.id}, which is itself a variant`);
    // The grader and the baseline belong to the base task. Anything they
    // depend on has to be the same, or the variant is graded on a workload
    // it was not given.
    const same = [
      "scale",
      "contract",
      "config",
      "sla",
      "workloadOps",
      "prompt",
      "testing",
      "checkWeights",
      "requiredBindings",
      "requiredExports",
    ] as const;
    for (const key of same) {
      if (JSON.stringify(task[key]) !== JSON.stringify(base[key])) {
        problems.push(`${task.id}: ${key} differs from ${base.id}'s`);
      }
    }
    if (task.budget?.monthlyUsd !== base.budget?.monthlyUsd) {
      problems.push(`${task.id}: budget differs from ${base.id}'s`);
    }
  }
  for (const task of tasks) {
    if (task.peakSection === false && !task.scale?.peaks?.length) {
      problems.push(`${task.id}: leaves out a peak section it would not have had: the task has no peaks`);
    }
    if (task.testingSection === false && !task.testing) {
      problems.push(`${task.id}: leaves out what the brief says of the suite, and the task says nothing of it`);
    }
  }
  return problems;
}
