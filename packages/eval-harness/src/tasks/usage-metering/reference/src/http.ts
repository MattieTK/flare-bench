/** Units to add, by period then customer. What one batch comes to. */
export type Deltas = Record<string, Record<string, number>>;

export interface UsageEvent {
  customerId: string;
  units: number;
  /** The UTC month the event belongs to, YYYY-MM. */
  period: string;
}

export interface UsageView {
  units: number;
  quota: number | null;
}

export interface CustomerUsage extends UsageView {
  customerId: string;
}

type Awaitable<T> = T | Promise<T>;

/** Where usage is kept. The HTTP layer below is the same whatever is behind it. */
export interface UsageStore {
  /** Counts a validated batch unless its id was counted before. */
  ingest(batchId: string, deltas: Deltas, events: UsageEvent[]): Awaitable<{ duplicate: boolean }>;
  setQuotas(quotas: Array<[customerId: string, monthlyUnits: number]>): Awaitable<void>;
  usage(customerId: string, period: string): Awaitable<UsageView>;
  /** Customers over quota in the period, ordered by customerId. */
  overages(period: string): Awaitable<CustomerUsage[]>;
  /** Customers with usage in the period, ordered by customerId. */
  invoice(period: string): Awaitable<CustomerUsage[]>;
}

const MAX_EVENTS = 500;
const MAX_QUOTAS = 1000;
const MAX_UNITS = 1_000_000;
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

/**
 * Adds a batch up, or returns null if any part of it is invalid. This runs
 * before the store hears of the batch, so a rejected batch leaves no trace
 * and its id can be used again.
 */
function readBatch(body: unknown): { batchId: string; deltas: Deltas; events: UsageEvent[] } | null {
  if (typeof body !== "object" || body === null) return null;
  const { batchId, events } = body as { batchId?: unknown; events?: unknown };
  if (!validId(batchId) || !Array.isArray(events) || events.length === 0 || events.length > MAX_EVENTS) return null;

  const deltas: Deltas = {};
  const read: UsageEvent[] = [];
  for (const event of events as Array<{ customerId?: unknown; units?: unknown; ts?: unknown } | null>) {
    if (typeof event !== "object" || event === null) return null;
    const { customerId, units, ts } = event;
    if (!validId(customerId)) return null;
    if (typeof units !== "number" || !Number.isInteger(units) || units < 1 || units > MAX_UNITS) return null;
    if (typeof ts !== "string") return null;
    const at = new Date(ts);
    if (Number.isNaN(at.getTime())) return null;
    // toISOString is always UTC, whatever offset the timestamp was written with.
    const period = at.toISOString().slice(0, 7);
    const byCustomer = (deltas[period] ??= {});
    byCustomer[customerId] = (byCustomer[customerId] ?? 0) + units;
    read.push({ customerId, units, period });
  }
  return { batchId, deltas, events: read };
}

const invalid = (error: string) => Response.json({ error }, { status: 400 });
const notFound = () => Response.json({ error: "not_found" }, { status: 404 });

function describe(row: CustomerUsage) {
  return { customerId: row.customerId, units: row.units, quota: row.quota };
}

export async function handle(request: Request, store: UsageStore): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/_health") return Response.json({ ok: true });

  if (method === "POST" && path === "/v1/usage/batches") {
    const batch = readBatch(await request.json().catch(() => null));
    if (!batch) return invalid("invalid_batch");
    const { duplicate } = await store.ingest(batch.batchId, batch.deltas, batch.events);
    return Response.json({ batchId: batch.batchId, accepted: duplicate ? 0 : batch.events.length, duplicate });
  }

  if (method === "PUT" && path === "/v1/quotas") {
    const body = (await request.json().catch(() => null)) as { quotas?: unknown } | null;
    const quotas = body?.quotas;
    if (!Array.isArray(quotas) || quotas.length === 0 || quotas.length > MAX_QUOTAS) return invalid("invalid_quotas");
    const pairs: Array<[string, number]> = [];
    for (const q of quotas as Array<{ customerId?: unknown; monthlyUnits?: unknown } | null>) {
      if (
        typeof q !== "object" ||
        q === null ||
        !validId(q.customerId) ||
        typeof q.monthlyUnits !== "number" ||
        !Number.isInteger(q.monthlyUnits) ||
        q.monthlyUnits < 0
      ) {
        return invalid("invalid_quotas");
      }
      pairs.push([q.customerId, q.monthlyUnits]);
    }
    await store.setQuotas(pairs);
    return Response.json({ updated: pairs.length });
  }

  if (method !== "GET") return notFound();

  const usage = path.match(/^\/v1\/customers\/([^/]+)\/usage$/);
  if (usage) {
    const period = url.searchParams.get("period") ?? "";
    if (!PERIOD.test(period)) return invalid("invalid_period");
    const customerId = decodeURIComponent(usage[1]);
    const view = await store.usage(customerId, period);
    return Response.json({
      customerId,
      period,
      units: view.units,
      quota: view.quota,
      over: view.quota !== null && view.units > view.quota,
    });
  }

  if (path === "/v1/overages") {
    const period = url.searchParams.get("period") ?? "";
    if (!PERIOD.test(period)) return invalid("invalid_period");
    const rows = await store.overages(period);
    return Response.json({ period, customers: rows.map(describe) });
  }

  const invoice = path.match(/^\/v1\/invoices\/([^/]+)$/);
  if (invoice) {
    const period = invoice[1];
    if (!PERIOD.test(period)) return invalid("invalid_period");
    const rows = await store.invoice(period);
    const lines = rows.map((row) =>
      JSON.stringify({
        ...describe(row),
        overageUnits: row.quota === null ? 0 : Math.max(0, row.units - row.quota),
      }),
    );
    return new Response(lines.length ? `${lines.join("\n")}\n` : "", {
      headers: { "content-type": "application/x-ndjson" },
    });
  }

  return notFound();
}
