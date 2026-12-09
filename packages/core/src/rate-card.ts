/**
 * Cloudflare Developer Platform rate card (Workers Paid) and bill projection.
 *
 * Every rate below was read from the cited developers.cloudflare.com page on
 * RATE_CARD_RETRIEVED_AT. Rates change: when refreshing, update the date and
 * re-check each `sourceUrl`. Nothing here is an estimate except where a note
 * says "derived".
 */

export const RATE_CARD_RETRIEVED_AT = "2026-12-09";

/** Workers Paid minimum monthly charge per account. */
export const WORKERS_PAID_PLAN_USD = 5;

export type UsageDimension =
  | "workers.requests"
  | "workers.cpuMs"
  | "do.requests"
  | "do.durationGbS"
  | "do.rowsRead"
  | "do.rowsWritten"
  | "do.storageGbMonth"
  | "d1.rowsRead"
  | "d1.rowsWritten"
  | "d1.storageGbMonth"
  | "kv.reads"
  | "kv.writes"
  | "kv.deletes"
  | "kv.lists"
  | "kv.storageGbMonth"
  | "r2.classA"
  | "r2.classB"
  | "r2.storageGbMonth"
  | "queues.operations"
  | "workflows.steps"
  | "workflows.storageGbMonth"
  | "logs.ingestGb"
  | "ai.neurons"
  | "vectorize.queriedDimensions"
  | "vectorize.storedDimensions"
  | "analyticsEngine.dataPoints"
  | "dynamicWorkers.uniquePerDay";

export interface RateDimension {
  id: UsageDimension;
  product: string;
  label: string;
  /** Price in USD for `unitSize` units. */
  usdPerUnit: number;
  unitSize: number;
  /** Monthly allowance included in Workers Paid; 0 when there is none. */
  includedPerMonth: number;
  /** Billable usage is rounded up to the next whole `unitSize` before pricing. */
  roundUp: boolean;
  sourceUrl: string;
  note?: string;
  /** A dated future price announced on the source page. */
  scheduled?: { usdPerUnit: number; effective: string };
}

const DOCS = "https://developers.cloudflare.com";
const M = 1_000_000;

export const RATE_CARD: RateDimension[] = [
  {
    id: "workers.requests",
    product: "Workers",
    label: "Requests",
    usdPerUnit: 0.3,
    unitSize: M,
    includedPerMonth: 10 * M,
    roundUp: false,
    sourceUrl: `${DOCS}/workers/platform/pricing/`,
    note: "Inbound invocations only. Subrequests, static-asset requests that do not invoke the Worker, and Service Binding calls are free. Workflow invocations and Dynamic Worker calls bill on this SKU.",
  },
  {
    id: "workers.cpuMs",
    product: "Workers",
    label: "CPU milliseconds",
    usdPerUnit: 0.02,
    unitSize: M,
    includedPerMonth: 30 * M,
    roundUp: false,
    sourceUrl: `${DOCS}/workers/platform/pricing/`,
    note: "CPU time only; waiting on I/O is free.",
  },
  {
    id: "do.requests",
    product: "Durable Objects",
    label: "Requests",
    usdPerUnit: 0.15,
    unitSize: M,
    includedPerMonth: M,
    roundUp: true,
    sourceUrl: `${DOCS}/durable-objects/platform/pricing/`,
    note: "HTTP requests, RPC sessions and alarm invocations. Incoming WebSocket messages count at 20:1.",
  },
  {
    id: "do.durationGbS",
    product: "Durable Objects",
    label: "Duration (GB-s)",
    usdPerUnit: 12.5,
    unitSize: M,
    includedPerMonth: 400_000,
    roundUp: true,
    sourceUrl: `${DOCS}/durable-objects/platform/pricing/`,
    note: "Wall-clock time at a fixed 128 MB while the object is active, or idle in memory but not eligible for hibernation.",
  },
  {
    id: "do.rowsRead",
    product: "Durable Objects",
    label: "SQLite rows read",
    usdPerUnit: 0.001,
    unitSize: M,
    includedPerMonth: 25_000 * M,
    roundUp: true,
    sourceUrl: `${DOCS}/durable-objects/platform/pricing/`,
  },
  {
    id: "do.rowsWritten",
    product: "Durable Objects",
    label: "SQLite rows written",
    usdPerUnit: 1,
    unitSize: M,
    includedPerMonth: 50 * M,
    roundUp: true,
    sourceUrl: `${DOCS}/durable-objects/platform/pricing/`,
    note: "Deletes and setAlarm() count as rows written.",
  },
  {
    id: "do.storageGbMonth",
    product: "Durable Objects",
    label: "SQLite storage (GB-month)",
    usdPerUnit: 0.2,
    unitSize: 1,
    includedPerMonth: 5,
    roundUp: true,
    sourceUrl: `${DOCS}/durable-objects/platform/pricing/`,
  },
  {
    id: "d1.rowsRead",
    product: "D1",
    label: "Rows read",
    usdPerUnit: 0.001,
    unitSize: M,
    includedPerMonth: 25_000 * M,
    roundUp: false,
    sourceUrl: `${DOCS}/d1/platform/pricing/`,
    note: "Rows scanned, not rows returned: an unindexed filter reads the whole table.",
  },
  {
    id: "d1.rowsWritten",
    product: "D1",
    label: "Rows written",
    usdPerUnit: 1,
    unitSize: M,
    includedPerMonth: 50 * M,
    roundUp: false,
    sourceUrl: `${DOCS}/d1/platform/pricing/`,
    note: "Each index touched by a write adds one row written.",
  },
  {
    id: "d1.storageGbMonth",
    product: "D1",
    label: "Storage (GB-month)",
    usdPerUnit: 0.75,
    unitSize: 1,
    includedPerMonth: 5,
    roundUp: false,
    sourceUrl: `${DOCS}/d1/platform/pricing/`,
  },
  {
    id: "kv.reads",
    product: "KV",
    label: "Keys read",
    usdPerUnit: 0.5,
    unitSize: M,
    includedPerMonth: 10 * M,
    roundUp: false,
    sourceUrl: `${DOCS}/kv/platform/pricing/`,
    note: "Reads of keys that do not exist are billed.",
  },
  {
    id: "kv.writes",
    product: "KV",
    label: "Keys written",
    usdPerUnit: 5,
    unitSize: M,
    includedPerMonth: M,
    roundUp: false,
    sourceUrl: `${DOCS}/kv/platform/pricing/`,
  },
  {
    id: "kv.deletes",
    product: "KV",
    label: "Keys deleted",
    usdPerUnit: 5,
    unitSize: M,
    includedPerMonth: M,
    roundUp: false,
    sourceUrl: `${DOCS}/kv/platform/pricing/`,
  },
  {
    id: "kv.lists",
    product: "KV",
    label: "List requests",
    usdPerUnit: 5,
    unitSize: M,
    includedPerMonth: M,
    roundUp: false,
    sourceUrl: `${DOCS}/kv/platform/pricing/`,
  },
  {
    id: "kv.storageGbMonth",
    product: "KV",
    label: "Storage (GB-month)",
    usdPerUnit: 0.5,
    unitSize: 1,
    includedPerMonth: 1,
    roundUp: false,
    sourceUrl: `${DOCS}/kv/platform/pricing/`,
  },
  {
    id: "r2.classA",
    product: "R2",
    label: "Class A operations",
    usdPerUnit: 4.5,
    unitSize: M,
    includedPerMonth: M,
    roundUp: true,
    sourceUrl: `${DOCS}/r2/pricing/`,
    note: "Writes and lists (PutObject, ListObjects, multipart parts). DeleteObject is free.",
  },
  {
    id: "r2.classB",
    product: "R2",
    label: "Class B operations",
    usdPerUnit: 0.36,
    unitSize: M,
    includedPerMonth: 10 * M,
    roundUp: true,
    sourceUrl: `${DOCS}/r2/pricing/`,
    note: "Reads (GetObject, HeadObject).",
  },
  {
    id: "r2.storageGbMonth",
    product: "R2",
    label: "Standard storage (GB-month)",
    usdPerUnit: 0.015,
    unitSize: 1,
    includedPerMonth: 10,
    roundUp: true,
    sourceUrl: `${DOCS}/r2/pricing/`,
    scheduled: { usdPerUnit: 0.0185, effective: "2027-01-01" },
    note: "The new rate applies to new subscriptions from 2027-01-01 and existing ones from 2027-03-15.",
  },
  {
    id: "queues.operations",
    product: "Queues",
    label: "Operations",
    usdPerUnit: 0.4,
    unitSize: M,
    includedPerMonth: M,
    roundUp: false,
    sourceUrl: `${DOCS}/queues/platform/pricing/`,
    note: "One per 64 KB written, read or deleted: a delivered message is 3 operations, and each retry adds a read.",
  },
  {
    id: "workflows.steps",
    product: "Workflows",
    label: "Steps",
    usdPerUnit: 0.8,
    unitSize: 100_000,
    includedPerMonth: 500_000,
    roundUp: false,
    sourceUrl: `${DOCS}/workflows/reference/pricing/`,
    note: "$8 per million. Sleeps and event waits count as steps; retries do not.",
  },
  {
    id: "workflows.storageGbMonth",
    product: "Workflows",
    label: "State storage (GB-month)",
    usdPerUnit: 0.2,
    unitSize: 1,
    includedPerMonth: 1,
    roundUp: false,
    sourceUrl: `${DOCS}/workflows/reference/pricing/`,
  },
  {
    id: "logs.ingestGb",
    product: "Workers Logs",
    label: "Log ingestion (GB)",
    usdPerUnit: 0.25,
    unitSize: 1,
    includedPerMonth: 50,
    roundUp: false,
    sourceUrl: `${DOCS}/observability/pricing/`,
    note: "Allowance is shared account-wide with traces and other logs.",
  },
  {
    id: "ai.neurons",
    product: "Workers AI",
    label: "Neurons",
    usdPerUnit: 0.011,
    unitSize: 1000,
    // The free allocation is 10,000 neurons per day, not a monthly pool.
    includedPerMonth: 0,
    roundUp: false,
    sourceUrl: `${DOCS}/workers-ai/platform/pricing/`,
    note: "The 10,000-neuron free allocation is daily and is not modelled here.",
  },
  {
    id: "vectorize.queriedDimensions",
    product: "Vectorize",
    label: "Queried vector dimensions",
    usdPerUnit: 0.01,
    unitSize: M,
    includedPerMonth: 50 * M,
    roundUp: false,
    sourceUrl: `${DOCS}/vectorize/platform/pricing/`,
    note: "(queried vectors + stored vectors) x dimensions per month.",
  },
  {
    id: "vectorize.storedDimensions",
    product: "Vectorize",
    label: "Stored vector dimensions",
    usdPerUnit: 0.05,
    unitSize: 100 * M,
    includedPerMonth: 10 * M,
    roundUp: false,
    sourceUrl: `${DOCS}/vectorize/platform/pricing/`,
  },
  {
    id: "analyticsEngine.dataPoints",
    product: "Analytics Engine",
    label: "Data points written",
    usdPerUnit: 0.25,
    unitSize: M,
    includedPerMonth: 10 * M,
    roundUp: false,
    sourceUrl: `${DOCS}/analytics/analytics-engine/pricing/`,
    note: "Published rate; the pricing page says usage is not currently billed.",
  },
  {
    id: "dynamicWorkers.uniquePerDay",
    product: "Dynamic Workers",
    label: "Unique Dynamic Workers per day",
    usdPerUnit: 0.002,
    unitSize: 1,
    includedPerMonth: 1000,
    roundUp: false,
    sourceUrl: `${DOCS}/dynamic-workers/pricing/`,
    note: "Keyed on ID plus code: loading without a stable ID makes every invocation a new unique Worker.",
  },
];

const RATE_BY_ID = new Map(RATE_CARD.map((r) => [r.id, r]));

export function getRate(id: UsageDimension): RateDimension {
  const rate = RATE_BY_ID.get(id);
  if (!rate) throw new Error(`No rate for usage dimension: ${id}`);
  return rate;
}

/** Seconds in the 30-day month Cloudflare's own pricing examples use. */
export const SECONDS_PER_MONTH = 30 * 24 * 60 * 60;
/** Durable Object duration is billed at a fixed 128 MB. */
export const DO_BILLED_GB = 0.128;
/** Incoming WebSocket messages to a Durable Object bill as requests at 20:1. */
export const DO_WS_MESSAGES_PER_REQUEST = 20;
/** Queue operations are metered per 64 KB chunk. */
export const QUEUE_CHUNK_BYTES = 64 * 1024;

export type MonthlyUsage = Partial<Record<UsageDimension, number>>;

export interface BillLine {
  dimension: UsageDimension;
  product: string;
  label: string;
  quantity: number;
  billableQuantity: number;
  usd: number;
}

export interface Bill {
  totalUsd: number;
  /** Usage charges per product, largest first. */
  byProduct: Array<{ product: string; usd: number }>;
  lines: BillLine[];
  planFeeUsd: number;
}

export interface PricingOptions {
  /**
   * Subtract Workers Paid included allowances and apply round-up rules.
   * true (default) is what an account would actually be invoiced.
   * false is the marginal cost of the usage — the right basis for comparing
   * two designs, since it does not let an allowance hide a wasteful one.
   */
  applyAllowances?: boolean;
  /** Add the $5 Workers Paid plan fee to the total. Default false. */
  includePlanFee?: boolean;
  /** ISO date; picks a scheduled rate once it is in effect. Defaults to the card's retrieval date. */
  asOf?: string;
}

function roundUsd(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

export function priceMonthlyUsage(
  usage: MonthlyUsage,
  options: PricingOptions = {},
): Bill {
  const applyAllowances = options.applyAllowances ?? true;
  const asOf = options.asOf ?? RATE_CARD_RETRIEVED_AT;
  const lines: BillLine[] = [];

  for (const rate of RATE_CARD) {
    const quantity = usage[rate.id] ?? 0;
    if (!(quantity > 0)) continue;
    const price =
      rate.scheduled && asOf >= rate.scheduled.effective
        ? rate.scheduled.usdPerUnit
        : rate.usdPerUnit;
    let billable = applyAllowances
      ? Math.max(0, quantity - rate.includedPerMonth)
      : quantity;
    if (applyAllowances && rate.roundUp && billable > 0) {
      billable = Math.ceil(billable / rate.unitSize) * rate.unitSize;
    }
    lines.push({
      dimension: rate.id,
      product: rate.product,
      label: rate.label,
      quantity,
      billableQuantity: billable,
      usd: roundUsd((billable / rate.unitSize) * price),
    });
  }

  const productTotals = new Map<string, number>();
  for (const line of lines) {
    productTotals.set(
      line.product,
      (productTotals.get(line.product) ?? 0) + line.usd,
    );
  }
  const planFeeUsd = options.includePlanFee ? WORKERS_PAID_PLAN_USD : 0;
  const usageUsd = lines.reduce((s, l) => s + l.usd, 0);

  return {
    totalUsd: roundUsd(usageUsd + planFeeUsd),
    byProduct: [...productTotals.entries()]
      .map(([product, usd]) => ({ product, usd: roundUsd(usd) }))
      .sort((a, b) => b.usd - a.usd),
    lines: lines.sort((a, b) => b.usd - a.usd),
    planFeeUsd,
  };
}

export function addUsage(a: MonthlyUsage, b: MonthlyUsage): MonthlyUsage {
  const out: MonthlyUsage = { ...a };
  for (const [k, v] of Object.entries(b) as Array<[UsageDimension, number]>) {
    out[k] = (out[k] ?? 0) + v;
  }
  return out;
}

export function scaleUsage(usage: MonthlyUsage, factor: number): MonthlyUsage {
  const out: MonthlyUsage = {};
  for (const [k, v] of Object.entries(usage) as Array<[UsageDimension, number]>) {
    out[k] = v * factor;
  }
  return out;
}
