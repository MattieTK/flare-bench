import type { ApiContract } from "./contract.ts";

/**
 * The response contract of each task: what its grader reads and what each
 * value means. Rendered into the brief; enforced against the grader's actual
 * reads by `eval verify-reference`. See `contract.ts`.
 *
 * Write meanings so that two careful engineers would return the same number.
 * "balance: the tenant's balance" is not a meaning.
 */
export const TASK_CONTRACTS: Record<string, ApiContract> = {
  "edge-rate-ledger": {
    messages: [
      { endpoint: "POST /v1/tenants", status: 200 },
      {
        endpoint: "POST /v1/consume",
        when: "charged, or a repeat of an idempotencyKey that was charged",
        status: 200,
        fields: {
          allowed: "true",
          deduped:
            "false for a new charge; true when this idempotencyKey was already charged, in which case nothing is charged again and balance and remaining repeat the values of the original response",
          balance: "quota units the tenant has left: quotaLimit minus every unit charged so far, this request included",
          remaining: "units that could be consumed right now: the smaller of balance and the tokens currently in the bucket",
        },
      },
      {
        endpoint: "POST /v1/consume",
        when: "refused because the units exceed the quota left or the tokens in the bucket",
        status: 429,
        fields: {
          allowed: "false",
          remaining: "as above; nothing was charged",
          retryAfterMs: "milliseconds until the bucket could cover the request",
        },
      },
      {
        endpoint: "GET /v1/tenants/:tenantId/balance",
        status: 200,
        fields: {
          usedUnits: "every unit charged to the tenant, whether or not it has reached D1 yet",
          settledUnits: "the part of usedUnits already written to ledger_events in D1",
          balance: "quotaLimit minus usedUnits",
        },
      },
      {
        endpoint: "POST /v1/tenants/:tenantId/export",
        status: 200,
        fields: { key: "the R2 key of the export, to pass to GET /v1/exports?key=" },
      },
      {
        endpoint: "GET /v1/exports",
        status: 200,
        body: "the export as NDJSON: one line per settled ledger event of the tenant and no other lines",
      },
    ],
    rules: [
      "A request for more units than the tenant has left is refused whole: 429 and nothing charged.",
      "POST /v1/flush with body { tenantId } returns only once every buffered event of that tenant is in D1. A balance read straight afterwards shows settledUnits equal to usedUnits.",
    ],
  },

  "collab-crdt-engine": {
    messages: [
      {
        endpoint: "WS /v1/docs/:docId/ws",
        when: "to the sender, after every op message it sends, including one whose opId was already applied",
        fields: {
          type: '"ack"',
          opId: "the opId of the op being acknowledged",
        },
      },
      {
        endpoint: "WS /v1/docs/:docId/ws",
        when: "once on connect, when ops with seq greater than sinceSeq exist",
        fields: {
          type: '"sync"',
          "ops[].seq":
            "sequence number of a replayed op; ops holds every stored op with seq greater than sinceSeq, in seq order, and no others",
        },
      },
      {
        endpoint: "GET /v1/docs/:docId/state",
        status: 200,
        fields: {
          fields: "the merged document: an object mapping each key to the value of its winning op",
          opLogCount: "number of op rows currently stored in the Durable Object's SQLite op log; 0 straight after a compaction",
        },
      },
      {
        endpoint: "POST /v1/docs/:docId/compact",
        status: 200,
        fields: {
          ok: "true",
          prunedOps: "number of op rows this compaction deleted from the op log",
          r2Key: "key of the snapshot written to SNAPSHOT_R2",
        },
      },
      {
        endpoint: "GET /v1/search",
        status: 200,
        fields: {
          "matches[].doc_id": "docId of a document whose text matches q; matches is an array, best match first",
        },
      },
    ],
    rules: [
      "A repeated opId changes nothing and is given no new seq, whatever its key, value or hlcTs. It is still acknowledged.",
      "The winning op for a key is the one with the highest hlcTs; on equal hlcTs the lexicographically greater clientId wins.",
      "seq starts at 1 and increases by 1 for each new op the document accepts.",
      "Other messages may be sent on the socket (for example the op broadcast); the grader ignores them.",
      "GET /v1/docs/:docId/state?nocache=1 bypasses any cache and reads the Durable Object.",
      "Compaction snapshots the whole document and deletes every op row. The document's state is unchanged by it.",
      "After a compaction the document is found by a search for any word in the string values of its fields.",
    ],
  },

  "durable-etl-pipeline": {
    messages: [
      {
        endpoint: "POST /v1/ingest",
        status: 202,
        fields: {
          acceptedCount: "records of this request body that passed validation",
          quarantinedCount: "lines of this request body that were malformed JSON or failed validation",
          deduped:
            "false the first time a batchId is submitted; true for every later submission of the same batchId, which adds nothing to any total",
        },
      },
      {
        endpoint: "GET /v1/batches/:batchId",
        status: 200,
        fields: {
          status:
            '"queued", "running", "completed" or "failed"; "completed" once the partition output and catalog rows of the batch are written',
          acceptedCount: "as returned by the ingest request",
          quarantinedCount: "as returned by the ingest request",
          retries: "number of failed attempts the Workflow retried while processing the batch",
        },
      },
      {
        endpoint: "GET /v1/query",
        status: 200,
        fields: {
          totalAmount: "sum of amount over the matching records",
          count: "number of matching records",
          partitionsScanned: "partition objects read from R2 to answer this query",
          totalPartitions: "partitions registered in the catalog, across all tenants and dates",
        },
      },
    ],
    rules: [
      "A record is valid when eventId, tenant and category are non-empty strings, ts is an ISO 8601 timestamp and amount is a finite number.",
      "simulateTransientFailures=N makes the first N attempts of the batch's processing step throw. The Workflow retries past them, the batch still completes, and retries is at least N.",
      "A batch reaches status completed within 15 seconds of its ingest request.",
      "from and to are inclusive calendar dates (YYYY-MM-DD) compared with the date part of ts. tenant, from, to and category are each optional filters.",
      "A query reads only partitions its filters can match: when the catalog holds partitions of other tenants or dates, partitionsScanned is greater than 0 and less than totalPartitions.",
    ],
  },

  "edge-cache-shield": {
    messages: [
      { endpoint: "POST /admin/origins", status: 200 },
      {
        endpoint: "GET /cdn/:originId/*",
        when: "served from the origin or any cache tier",
        status: 200,
        body: "the origin's response body, byte for byte, with the origin's Content-Type",
        headers: {
          "X-Cache-Status":
            "HIT (edge cache), MISS (this request fetched the origin), COALESCE (waited on another request's origin fetch), RESERVE (served from R2) or STALE (expired copy served because the origin failed)",
        },
      },
      {
        endpoint: "GET /cdn/:originId/*",
        when: "the request has a Range header and the object is stored",
        status: 206,
        headers: {
          "Content-Range": "bytes start-end/total for the slice returned; the body is exactly those bytes",
        },
      },
      {
        endpoint: "GET /cdn/:originId/*",
        when: "the origin answers 5xx or times out and a copy is stored, however old",
        status: 200,
        headers: {
          "X-Cache-Status": "STALE",
          Warning: '110 - "Response is Stale"',
        },
      },
      { endpoint: "POST /admin/purge", status: 200 },
    ],
    rules: [
      "The path and query after /cdn/:originId are requested from the origin's baseUrl unchanged.",
      "Concurrent requests for a URL that is not cached cause exactly one origin request between them; all of them get a 200 with the same body.",
      "An object's tags are the space-separated values of the origin's Surrogate-Key response header.",
      "POST /admin/purge takes { tags?: string[], keys?: string[], originId?: string }. When it returns, no tier serves an object carrying any of the tags: the next request for one fetches the origin.",
      "Freshness follows the origin's Cache-Control max-age. A copy past max-age is revalidated against the origin; it is served as STALE only when the origin fails.",
      "A Range request for an object already stored is answered from R2 without an origin request.",
      "The first failed origin response is enough to serve the stored copy; do not wait for several failures.",
    ],
  },

  "sandboxed-plugin-mesh": {
    messages: [
      { endpoint: "POST /v1/plugins", status: 200 },
      { endpoint: "POST /v1/plugins/:tenantId/:pluginId/rollback", status: 200 },
      { endpoint: "POST /v1/tenants/:tenantId/secrets", status: 200 },
      {
        endpoint: "POST /v1/invoke/:tenantId/:pluginId",
        when: "the plugin ran and returned a 2xx response",
        status: 200,
        fields: {
          version: "the plugin's active version string, the one that ran",
          result: "the plugin's response body parsed as JSON, unmodified",
        },
      },
      {
        endpoint: "POST /v1/invoke/:tenantId/:pluginId",
        when: "the plugin's circuit breaker is open",
        status: 503,
        fields: { error: '"circuit_open"' },
      },
    ],
    rules: [
      "A plugin is an ES module whose default export has fetch(request, env). Each invocation calls it with a POST request whose JSON body is { event, payload }; event and payload default to \"invoke\" and {} when the invoke request omits them, including when its body is {}.",
      "Publishing a version makes it the active one. Rollback makes the named earlier version active; the next invocation runs it.",
      "A plugin's own fetch() to any address fails inside the plugin (it throws); the plugin keeps running and its response is returned as usual.",
      "Secrets reach a plugin as env.CAPABILITIES, an object of secret key to secret value. It contains a secret only when the secret's allowedPlugins lists the pluginId and the plugin version's capabilities lists the secret key. Every other key is absent.",
      "A plugin invocation fails when the plugin throws or returns a non-2xx response; the invoke request then gets a 5xx other than 503.",
      "The circuit breaker is per plugin. Three consecutive failed invocations open it; while open, invocations of that plugin return 503 without running it. Other tenants and plugins are unaffected.",
    ],
  },
};
