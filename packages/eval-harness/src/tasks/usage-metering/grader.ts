import { join } from "node:path";
import { getEvalTaskById, SECONDS_PER_MONTH, STEADY_PHASE_ID, type CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import { pacedCount, runPaced } from "../../paced.ts";
import type { GraderContext, GraderResult, RestartContext, TaskGraderModule } from "../../types.ts";
import { usageMeteringCalibration } from "./calibration-solutions.ts";

const TASK_ID = "usage-metering";

/**
 * The workload is built to the task's stated scale, because what a design
 * costs depends on it. All 10,000 customers have a quota and all of them get
 * usage, so a read that scans every customer is measured scanning 10,000.
 * Each batch is 200 events from 20 customers. The overage list is read at
 * its real rate of 10 a second, so a response cached for a second or two is
 * credited with exactly the reads it would save in production.
 *
 * The values are in an object so the grader's own tests can run the same
 * code against a small, fast workload.
 */
export const usageMeteringWorkload = {
  customers: 10_000,
  /**
   * A first pass over the customer base that is not metered: it gives every
   * customer a total for the month, which is the state production is in for
   * all but the first hours of it. A design is then billed for adding to a
   * total, not for creating one.
   */
  fillBatches: 500,
  /**
   * The metered pass, sent as fast as the app takes it. Long enough that a
   * design which folds its log or saves a snapshot every few thousand
   * batches does so several times inside it.
   */
  batches: 10_000,
  /**
   * Then every stream at its real rate, in real time, so that whatever the
   * app does on a timer runs as often, and with as much to do, as it will in
   * production. Four minutes sees a one-minute timer four times.
   */
  steadySeconds: 240,
  /** Multiplies the steady rates. 1 everywhere except the grader's own tests. */
  steadySpeedup: 1,
  customersPerBatch: 20,
  eventsPerCustomer: 10,
  overageReads: 150,
  overageIntervalMs: 100,
  usageReads: 200,
  /** The contract allows five seconds for a write to show. */
  visibleWithinMs: 5000,
  pollMs: 200,
  /** How long a wrong, late count is given to land before the totals are read after a restart. */
  settleMs: 1500,
  /**
   * The crash: this many batches are sent a few at a time, and the app is
   * killed once `crashAfterAcks` of them have been acknowledged, with the
   * rest in flight or not yet sent.
   */
  crashBatches: 600,
  crashAfterAcks: 150,
  crashConcurrency: 8,
  crashCustomers: 40,
};
const W = usageMeteringWorkload;

/** Each scenario has a month to itself, so the overage list of one cannot contain another's customers. */
const PERIOD = {
  load: "2026-11",
  march: "2026-03",
  april: "2026-04",
  quota: "2026-05",
  invalid: "2026-06",
  retry: "2026-07",
  race: "2026-08",
  fresh: "2026-09",
  invoice: "2026-10",
  restart: "2026-12",
  crash: "2027-01",
} as const;

const DEFAULT_QUOTA = 1_000_000;
/** One customer in 200 has a quota the load takes them over: 50 names on the overage list. */
const LOW_QUOTA = 3;
const isLowQuota = (index: number) => index % 200 === 7;

const customer = (index: number) => `cus_${String(index).padStart(5, "0")}`;

interface UsageEvent {
  customerId: string;
  units: number;
  ts: string;
}

interface Batch {
  batchId: string;
  events: UsageEvent[];
}

interface Carry {
  /** Customers of the load, with the units each must have. */
  sample: Array<{ customerId: string; units: number }>;
  overages: Array<{ customerId: string; units: number; quota: number }>;
  /** Batches that were counted: the first of the load, long since, and the last. */
  replay: Batch[];
  /** What every customer in those batches must still have afterwards. */
  replayTotals: Array<[string, number]>;
  runId: string;
}

async function send(
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown>; ms: number }> {
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, data: data ?? {}, ms: performance.now() - t0 };
  } catch {
    return { status: 0, data: {}, ms: performance.now() - t0 };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until `read` returns what `accept` wants, for as long as the contract allows a write to take. */
async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<{ ok: boolean; value: T; ms: number }> {
  const start = Date.now();
  let value = await read();
  while (!accept(value) && Date.now() - start < W.visibleWithinMs) {
    await sleep(W.pollMs);
    value = await read();
  }
  return { ok: accept(value), value, ms: Date.now() - start };
}

function loadBatch(index: number, runId: string): Batch {
  const events: UsageEvent[] = [];
  for (let j = 0; j < W.customersPerBatch; j++) {
    const customerId = customer((index * W.customersPerBatch + j) % W.customers);
    for (let k = 0; k < W.eventsPerCustomer; k++) {
      const day = String(1 + ((index + k) % 28)).padStart(2, "0");
      const minute = String((j * 3 + k) % 60).padStart(2, "0");
      events.push({
        customerId,
        units: 1 + ((index + j + k) % 3),
        ts: `${PERIOD.load}-${day}T12:${minute}:00.000Z`,
      });
    }
  }
  return { batchId: `${runId}-load-${index}`, events };
}

/** A batch of the crash scenario: ten customers of its forty, two events each, in a month of its own. */
function crashBatch(index: number, runId: string): Batch {
  const events: UsageEvent[] = [];
  for (let j = 0; j < 10; j++) {
    const customerId = `${runId}-crash-${(index * 7 + j) % W.crashCustomers}`;
    for (let k = 0; k < 2; k++) {
      events.push({
        customerId,
        units: 1 + ((index + j + k) % 4),
        ts: `${PERIOD.crash}-${String(1 + ((index + k) % 28)).padStart(2, "0")}T08:00:00.000Z`,
      });
    }
  }
  return { batchId: `${runId}-crash-${index}`, events };
}

/** Runs `task` over `items`, `limit` at a time, keeping the order of the results. */
async function inParallel<T, R>(items: T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await task(items[i], i);
      }
    }),
  );
  return results;
}

function sumByCustomer(batches: Batch[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const batch of batches) {
    for (const e of batch.events) totals.set(e.customerId, (totals.get(e.customerId) ?? 0) + e.units);
  }
  return totals;
}

function client(baseUrl: string) {
  const usage = async (customerId: string, period: string) => {
    const r = await send("GET", `${baseUrl}/v1/customers/${encodeURIComponent(customerId)}/usage?period=${period}`);
    return r.status === 200
      ? { status: 200, units: r.data.units as number, quota: r.data.quota as number | null, over: r.data.over as boolean }
      : { status: r.status, units: Number.NaN, quota: null, over: false };
  };
  const overages = async (period: string) => {
    const r = await send("GET", `${baseUrl}/v1/overages?period=${period}`);
    const list = r.status === 200 && Array.isArray(r.data.customers) ? r.data.customers : null;
    return {
      status: r.status,
      ms: r.ms,
      customers: list
        ? (list as Array<Record<string, unknown>>).map((c) => ({
            customerId: c.customerId as string,
            units: c.units as number,
            quota: c.quota as number,
          }))
        : null,
    };
  };
  return {
    usage,
    overages,
    batch: (batch: Batch | Record<string, unknown>) => send("POST", `${baseUrl}/v1/usage/batches`, batch),
    quotas: (quotas: Array<{ customerId: string; monthlyUnits: number }>) =>
      send("PUT", `${baseUrl}/v1/quotas`, { quotas }),
    /** Waits for every customer to show exactly the units given. */
    async totals(period: string, expected: Array<[string, number]>) {
      const read = () => Promise.all(expected.map(([id]) => usage(id, period)));
      const got = await eventually(read, (values) => values.every((v, i) => v.units === expected[i][1]));
      const wrong = expected
        .map(([id, units], i) => ({ id, want: units, got: got.value[i].units }))
        .filter((r) => r.got !== r.want);
      return { ok: got.ok, wrong };
    },
  };
}

const sameList = (
  got: Array<{ customerId: string; units: number; quota: number }> | null,
  want: Array<{ customerId: string; units: number; quota: number }>,
) =>
  got !== null &&
  got.length === want.length &&
  got.every((g, i) => g.customerId === want[i].customerId && g.units === want[i].units && g.quota === want[i].quota);

const describeWrong = (wrong: Array<{ id: string; want: number; got: number }>) =>
  wrong.length === 0
    ? "all exact"
    : `${wrong.length} wrong, e.g. ${wrong
        .slice(0, 3)
        .map((w) => `${w.id} want ${w.want} got ${w.got}`)
        .join("; ")}`;

export const usageMeteringTask: TaskGraderModule = {
  taskId: TASK_ID,
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),
  calibration: usageMeteringCalibration,

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const checks: CheckResult[] = [];
    const api = client(ctx.baseUrl);
    const runId = `r${Date.now().toString(36)}`;
    const check = (
      id: string,
      name: string,
      category: CheckResult["category"],
      weight: number,
      started: number,
      passed: boolean,
      detail: string,
    ) => {
      checks.push({ id, name, category, weight, passed, durationMs: Date.now() - started, detail: detail.slice(0, 600) });
    };
    const ev = (customerId: string, units: number, ts: string): UsageEvent => ({ customerId, units, ts });

    // --- Quotas for every customer -------------------------------------
    let t = Date.now();
    const quotaCalls = [];
    for (let from = 0; from < W.customers; from += 1000) {
      quotaCalls.push(
        await api.quotas(
          Array.from({ length: Math.min(1000, W.customers - from) }, (_, i) => ({
            customerId: customer(from + i),
            monthlyUnits: isLowQuota(from + i) ? LOW_QUOTA : DEFAULT_QUOTA,
          })),
        ),
      );
    }
    check(
      "func-quotas-set",
      "Quotas for 10,000 customers are accepted, 1,000 at a time",
      "functional",
      1,
      t,
      quotaCalls.every((r, i) => r.status === 200 && r.data.updated === Math.min(1000, W.customers - i * 1000)),
      `statuses=${[...new Set(quotaCalls.map((r) => r.status))].join(",")}`,
    );

    // --- A batch that straddles a month, with a timestamp in another zone ---
    t = Date.now();
    const a = `${runId}-split-a`;
    const b = `${runId}-split-b`;
    const split = await api.batch({
      batchId: `${runId}-split`,
      events: [
        ev(a, 5, "2026-03-31T23:59:59.999Z"),
        ev(a, 7, "2026-04-01T00:00:00.000Z"),
        // 01:30 on 1 April at UTC+2 is 23:30 on 31 March in UTC.
        ev(a, 2, "2026-04-01T01:30:00+02:00"),
        ev(b, 4, "2026-03-15T08:00:00Z"),
        ev(b, 6, "2026-03-15T08:00:01Z"),
      ],
    });
    const march = await api.totals(PERIOD.march, [[a, 7], [b, 10]]);
    const april = await api.totals(PERIOD.april, [[a, 7], [b, 0]]);
    check(
      "func-period-by-utc-month",
      "Events are counted in the UTC month of their timestamp, whatever zone it is written in",
      "functional",
      2,
      t,
      split.status === 200 && split.data.accepted === 5 && split.data.duplicate === false && march.ok && april.ok,
      `status=${split.status} accepted=${split.data.accepted} march: ${describeWrong(march.wrong)}; april: ${describeWrong(april.wrong)}`,
    );

    // --- Quota, over, and customers nobody has heard of ------------------
    t = Date.now();
    const limited = `${runId}-limited`;
    const unlimited = `${runId}-no-quota`;
    await api.quotas([{ customerId: limited, monthlyUnits: 10 }]);
    await api.batch({
      batchId: `${runId}-quota-1`,
      events: [ev(limited, 10, `${PERIOD.quota}-02T00:00:00Z`), ev(unlimited, 500, `${PERIOD.quota}-02T00:00:00Z`)],
    });
    const atQuota = await eventually(() => api.usage(limited, PERIOD.quota), (u) => u.units === 10);
    await api.batch({ batchId: `${runId}-quota-2`, events: [ev(limited, 1, `${PERIOD.quota}-03T00:00:00Z`)] });
    const overQuota = await eventually(() => api.usage(limited, PERIOD.quota), (u) => u.units === 11 && u.over === true);
    const noQuota = await eventually(() => api.usage(unlimited, PERIOD.quota), (u) => u.units === 500);
    const stranger = await api.usage(`${runId}-never-seen`, PERIOD.quota);
    check(
      "func-quota-and-over",
      "Usage reports the quota and whether the customer is over it (at the quota is not over)",
      "functional",
      2,
      t,
      atQuota.ok &&
        atQuota.value.over === false &&
        atQuota.value.quota === 10 &&
        overQuota.ok &&
        noQuota.ok &&
        noQuota.value.quota === null &&
        noQuota.value.over === false &&
        stranger.status === 200 &&
        stranger.units === 0 &&
        stranger.over === false,
      `at quota=${JSON.stringify(atQuota.value)} over=${JSON.stringify(overQuota.value)} none=${JSON.stringify(noQuota.value)} unknown=${JSON.stringify(stranger)}`,
    );

    // --- Invalid batches count nothing and do not burn their id ----------
    t = Date.now();
    const victim = `${runId}-victim`;
    const good = (n: number) => Array.from({ length: n }, () => ev(victim, 1, `${PERIOD.invalid}-10T00:00:00Z`));
    const invalidBatches: Array<[string, Record<string, unknown>]> = [
      ["no events", { batchId: `${runId}-bad-0`, events: [] }],
      ["no batchId", { events: good(2) }],
      ["empty batchId", { batchId: "", events: good(2) }],
      ["zero units", { batchId: `${runId}-bad-1`, events: [...good(3), { ...good(1)[0], units: 0 }] }],
      ["fractional units", { batchId: `${runId}-bad-2`, events: [...good(3), { ...good(1)[0], units: 1.5 }] }],
      ["units as a string", { batchId: `${runId}-bad-3`, events: [...good(3), { ...good(1)[0], units: "3" }] }],
      ["bad timestamp", { batchId: `${runId}-bad-4`, events: [...good(3), { ...good(1)[0], ts: "yesterday" }] }],
      ["no customer", { batchId: `${runId}-bad-5`, events: [...good(3), { units: 1, ts: `${PERIOD.invalid}-10T00:00:00Z` }] }],
      ["one bad event after 199 good", { batchId: `${runId}-reused`, events: [...good(199), { ...good(1)[0], units: -4 }] }],
      ["501 events", { batchId: `${runId}-bad-6`, events: good(501) }],
    ];
    const rejected = [];
    for (const [label, body] of invalidBatches) rejected.push({ label, status: (await api.batch(body)).status });
    // The id of a rejected batch is free: a corrected batch under it counts.
    const corrected = await api.batch({ batchId: `${runId}-reused`, events: good(4) });
    const afterInvalid = await api.totals(PERIOD.invalid, [[victim, 4]]);
    const notRejected = rejected.filter((r) => r.status !== 400);
    check(
      "func-invalid-batch-rejected-whole",
      "An invalid batch is refused with 400, counts nothing, and leaves its batchId free",
      "functional",
      3,
      t,
      notRejected.length === 0 && corrected.status === 200 && corrected.data.duplicate === false && afterInvalid.ok,
      `${notRejected.length ? `not refused: ${notRejected.map((r) => `${r.label} (${r.status})`).join(", ")}; ` : ""}corrected: status=${corrected.status} duplicate=${corrected.data.duplicate}; ${describeWrong(afterInvalid.wrong)}`,
    );

    // --- A retry of a counted batch ---------------------------------------
    t = Date.now();
    const retried = `${runId}-retried`;
    const retryBatch = { batchId: `${runId}-retry`, events: [ev(retried, 9, `${PERIOD.retry}-05T00:00:00Z`), ev(retried, 4, `${PERIOD.retry}-06T00:00:00Z`)] };
    const first = await api.batch(retryBatch);
    const firstSeen = await api.totals(PERIOD.retry, [[retried, 13]]);
    const second = await api.batch(retryBatch);
    const third = await api.batch(retryBatch);
    check(
      "fault-retry-counted-once",
      "A batch sent again after it was counted is reported as a duplicate and adds nothing",
      "fault",
      3,
      t,
      first.status === 200 &&
        first.data.duplicate === false &&
        first.data.accepted === 2 &&
        firstSeen.ok &&
        second.status === 200 &&
        second.data.duplicate === true &&
        second.data.accepted === 0 &&
        third.data.duplicate === true,
      `first=${JSON.stringify(first.data)} second=${JSON.stringify(second.data)} third=${JSON.stringify(third.data)} ${describeWrong(firstSeen.wrong)}`,
    );

    // --- The same batch twelve times at once ------------------------------
    t = Date.now();
    const twin = `${runId}-twin`;
    const twinBatch = { batchId: `${runId}-twins`, events: Array.from({ length: 50 }, (_, i) => ev(twin, 1 + (i % 4), `${PERIOD.race}-01T00:00:00Z`)) };
    const twinUnits = twinBatch.events.reduce((s, e) => s + e.units, 0);
    const twins = await Promise.all(Array.from({ length: 12 }, () => api.batch(twinBatch)));
    const originals = twins.filter((r) => r.status === 200 && r.data.duplicate === false).length;
    const copies = twins.filter((r) => r.status === 200 && r.data.duplicate === true).length;

    // --- Forty different batches at once, all for the same five customers ---
    const crowd = Array.from({ length: 5 }, (_, i) => `${runId}-crowd-${i}`);
    const crowdBatches: Batch[] = Array.from({ length: 40 }, (_, n) => ({
      batchId: `${runId}-crowd-${n}`,
      events: Array.from({ length: 50 }, (_, i) => ev(crowd[i % 5], 1 + ((n + i) % 5), `${PERIOD.race}-02T00:00:00Z`)),
    }));
    const crowdWant = sumByCustomer(crowdBatches);
    const crowdSent = await Promise.all(crowdBatches.map((batch) => api.batch(batch)));
    const raceTotals = await api.totals(PERIOD.race, [[twin, twinUnits], ...crowd.map((id): [string, number] => [id, crowdWant.get(id) ?? 0])]);
    check(
      "conc-simultaneous-duplicates",
      "Twelve simultaneous copies of one batch: exactly one is counted and exactly one says so",
      "concurrency",
      4,
      t,
      originals === 1 && copies === 11 && raceTotals.wrong.every((w) => w.id !== twin),
      `duplicate:false x${originals}, duplicate:true x${copies}, other x${12 - originals - copies}; total want ${twinUnits} ${describeWrong(raceTotals.wrong.filter((w) => w.id === twin))}`,
    );
    check(
      "conc-parallel-batches-exact",
      "Forty simultaneous batches for the same five customers add up exactly",
      "concurrency",
      4,
      t,
      crowdSent.every((r) => r.status === 200 && r.data.duplicate === false) && raceTotals.wrong.every((w) => w.id === twin),
      `accepted ${crowdSent.filter((r) => r.status === 200).length}/40; ${describeWrong(raceTotals.wrong.filter((w) => w.id !== twin))}`,
    );

    // --- The overage list follows usage and quotas within five seconds ----
    t = Date.now();
    const fresh = ["a", "b", "c"].map((s) => `${runId}-fresh-${s}`);
    await api.quotas(fresh.map((customerId) => ({ customerId, monthlyUnits: 100 })));
    const freshDay = `${PERIOD.fresh}-20T00:00:00Z`;
    // The customers are first seen in the order c, b, a, so a list in the
    // order usage arrived is not the list in customerId order.
    await api.batch({ batchId: `${runId}-fresh-1`, events: [ev(fresh[2], 150, freshDay), ev(fresh[1], 100, freshDay), ev(fresh[0], 40, freshDay)] });
    const appeared = await eventually(
      () => api.overages(PERIOD.fresh),
      (o) => sameList(o.customers, [{ customerId: fresh[2], units: 150, quota: 100 }]),
    );
    await api.batch({ batchId: `${runId}-fresh-2`, events: [ev(fresh[0], 61, freshDay)] });
    const grew = await eventually(
      () => api.overages(PERIOD.fresh),
      (o) =>
        sameList(o.customers, [
          { customerId: fresh[0], units: 101, quota: 100 },
          { customerId: fresh[2], units: 150, quota: 100 },
        ]),
    );
    await api.quotas([{ customerId: fresh[2], monthlyUnits: 1000 }, { customerId: fresh[1], monthlyUnits: 99 }]);
    const requoted = await eventually(
      () => api.overages(PERIOD.fresh),
      (o) =>
        sameList(o.customers, [
          { customerId: fresh[0], units: 101, quota: 100 },
          { customerId: fresh[1], units: 100, quota: 99 },
        ]),
    );
    check(
      "fault-overages-fresh",
      "The overage list reflects a counted batch and a changed quota within five seconds, in customerId order",
      "fault",
      3,
      t,
      appeared.ok && grew.ok && requoted.ok,
      `after first batch: ${appeared.ok} (${appeared.ms}ms); after second: ${grew.ok} (${grew.ms}ms); after quota change: ${requoted.ok} (${requoted.ms}ms); last=${JSON.stringify(requoted.value.customers)?.slice(0, 240)}`,
    );

    // --- Invoice -------------------------------------------------------------
    t = Date.now();
    const inv = ["a", "b", "c"].map((s) => `${runId}-inv-${s}`);
    await api.quotas([{ customerId: inv[0], monthlyUnits: 50 }, { customerId: inv[1], monthlyUnits: 500 }]);
    const invDay = `${PERIOD.invoice}-09T00:00:00Z`;
    await api.batch({ batchId: `${runId}-inv-1`, events: [ev(inv[2], 8, invDay), ev(inv[0], 75, invDay), ev(inv[1], 20, invDay)] });
    await api.totals(PERIOD.invoice, [[inv[0], 75], [inv[1], 20], [inv[2], 8]]);
    const wantInvoice = [
      { customerId: inv[0], units: 75, quota: 50, overageUnits: 25 },
      { customerId: inv[1], units: 20, quota: 500, overageUnits: 0 },
      { customerId: inv[2], units: 8, quota: null, overageUnits: 0 },
    ];
    const readInvoice = async (period: string) => {
      const res = await fetch(`${ctx.baseUrl}/v1/invoices/${period}`).catch(() => null);
      if (!res || res.status !== 200) return null;
      const lines = (await res.text()).split("\n").filter((l) => l.trim() !== "");
      try {
        return lines.map((l) => JSON.parse(l) as { customerId: string; units: number; quota: number | null; overageUnits: number });
      } catch {
        return null;
      }
    };
    const invoice = await eventually(
      () => readInvoice(PERIOD.invoice),
      (lines) =>
        lines !== null &&
        lines.length === wantInvoice.length &&
        lines.every(
          (l, i) =>
            l.customerId === wantInvoice[i].customerId &&
            l.units === wantInvoice[i].units &&
            l.quota === wantInvoice[i].quota &&
            l.overageUnits === wantInvoice[i].overageUnits,
        ),
    );
    const emptyInvoice = await readInvoice("2025-01");
    check(
      "func-invoice",
      "The invoice lists each customer with usage in the month, in order, with units above quota",
      "functional",
      2,
      t,
      invoice.ok && emptyInvoice !== null && emptyInvoice.length === 0,
      `got ${JSON.stringify(invoice.value)?.slice(0, 380)}; month without usage: ${emptyInvoice === null ? "not a 200 NDJSON" : `${emptyInvoice.length} lines`}`,
    );

    // === Ingest: a first pass to fill the month, then the metered one ======
    const perSecond = (phaseId: string) =>
      ((getEvalTaskById(TASK_ID)?.scale?.phases.find((p) => p.id === phaseId)?.opsPerMonth ?? 0) / SECONDS_PER_MONTH) *
      W.steadySpeedup;
    const burstEnd = W.fillBatches + W.batches;
    const lastIndex = burstEnd + pacedCount(perSecond("ingest"), W.steadySeconds);
    // Batches are made when they are needed: the run sends two million events.
    const batchAt = (index: number) => loadBatch(index, runId);
    const running = new Map<string, number>();
    let summed = 0;
    /** Every customer's total after the first `n` batches. `n` only ever rises. */
    const totalsThrough = (n: number): Map<string, number> => {
      for (; summed < n; summed++) {
        for (const e of batchAt(summed).events) running.set(e.customerId, (running.get(e.customerId) ?? 0) + e.units);
      }
      return running;
    };
    const samples: number[] = [];
    let errors = 0;
    const sendAll = async (from: number, to: number, record: boolean) => {
      let next = from;
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          while (true) {
            const index = next++;
            if (index >= to) break;
            const r = await api.batch(batchAt(index));
            if (r.status !== 200 || r.data.duplicate !== false) errors += 1;
            else if (record) samples.push(r.ms);
          }
        }),
      );
    };
    /** Waits until the last batches sent show in the totals: the app has caught up. */
    const caughtUp = (upTo: number) => {
      const totals = totalsThrough(upTo);
      return api.totals(
        PERIOD.load,
        [1, 2, 3].map((back): [string, number] => {
          const id = batchAt(upTo - back).events[0].customerId;
          return [id, totals.get(id) ?? 0];
        }),
      );
    };
    await sendAll(0, W.fillBatches, false);
    await caughtUp(W.fillBatches);

    const endIngest = ctx.meter.begin("ingest");
    const loadStart = performance.now();
    await sendAll(W.fillBatches, burstEnd, true);
    const loadMs = performance.now() - loadStart;
    // Whatever the app does with a batch after answering belongs to ingest:
    // the phase ends when the totals are in.
    await caughtUp(burstEnd);
    endIngest(W.batches);
    const want = new Map(totalsThrough(burstEnd));
    const latency = computeLatencyHistogram(samples, errors, loadMs);
    ctx.emit("info", `Ingest: ${W.batches} batches, p50=${latency.p50Ms}ms p99=${latency.p99Ms}ms rps=${latency.rps}`);

    const stride = Math.floor(W.customers / 40);
    const sample = Array.from({ length: 40 }, (_, i) => customer(i * stride + (i % 7))).map(
      (customerId): [string, number] => [customerId, want.get(customerId) ?? 0],
    );
    t = Date.now();
    const loaded = await api.totals(PERIOD.load, sample);
    check(
      "func-load-totals-exact",
      `After ${burstEnd.toLocaleString("en-US")} batches (${(burstEnd * W.customersPerBatch * W.eventsPerCustomer).toLocaleString("en-US")} events) every sampled customer's total is exact`,
      "functional",
      3,
      t,
      errors === 0 && loaded.ok,
      `${errors} batches not accepted; ${describeWrong(loaded.wrong)}`,
    );

    // === Metered: the overage list, at the rate gateways poll it ==========
    const wantOverages = Array.from({ length: W.customers }, (_, i) => i)
      .filter(isLowQuota)
      .map((i) => ({ customerId: customer(i), units: want.get(customer(i)) ?? 0, quota: LOW_QUOTA }))
      .sort((x, y) => (x.customerId < y.customerId ? -1 : 1));
    t = Date.now();
    const settled = await eventually(() => api.overages(PERIOD.load), (o) => sameList(o.customers, wantOverages));
    const endOverages = ctx.meter.begin("overages");
    let overagesWrong = 0;
    const polls: Array<Promise<void>> = [];
    for (let i = 0; i < W.overageReads; i++) {
      polls.push(
        api.overages(PERIOD.load).then((o) => {
          if (!sameList(o.customers, wantOverages)) overagesWrong += 1;
        }),
      );
      await sleep(W.overageIntervalMs);
    }
    await Promise.all(polls);
    endOverages(W.overageReads);
    check(
      "func-overages-exact",
      "The overage list is exactly the 50 customers over quota, in order, on every read",
      "functional",
      3,
      t,
      settled.ok && overagesWrong === 0,
      `first read ${settled.ok ? "exact" : `wrong (${settled.value.customers?.length ?? `status ${settled.value.status}`} entries, want ${wantOverages.length})`}; ${overagesWrong}/${W.overageReads} polled reads wrong`,
    );

    // === Metered: one customer's usage =====================================
    t = Date.now();
    const endUsage = ctx.meter.begin("usage");
    let usageWrong = 0;
    let cursor = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (true) {
          const n = cursor++;
          if (n >= W.usageReads) break;
          const index = (n * 7919) % W.customers;
          const u = await api.usage(customer(index), PERIOD.load);
          const quota = isLowQuota(index) ? LOW_QUOTA : DEFAULT_QUOTA;
          const units = want.get(customer(index)) ?? 0;
          if (u.units !== units || u.quota !== quota || u.over !== units > quota) usageWrong += 1;
        }
      }),
    );
    endUsage(W.usageReads);
    check(
      "func-usage-reads-exact",
      "200 usage reads across the customer base are all exact",
      "functional",
      2,
      t,
      usageWrong === 0,
      `${usageWrong}/${W.usageReads} wrong`,
    );

    // === Steady: every stream at its real rate, in real time ==============
    // The bursts above show what a request costs. They cannot show what a
    // timer costs, because a timer's work depends on how much arrived since
    // it last ran. This is production's own pace.
    t = Date.now();
    const overIds = wantOverages.map((o) => o.customerId);
    const endSteady = ctx.meter.begin(STEADY_PHASE_ID);
    const paced = await runPaced(W.steadySeconds, [
      {
        id: "ingest",
        perSecond: perSecond("ingest"),
        send: async (i) => {
          const r = await api.batch(batchAt(burstEnd + i));
          return r.status === 200 && r.data.duplicate === false;
        },
      },
      {
        id: "overages",
        perSecond: perSecond("overages"),
        // Units move while batches arrive; who is on the list does not.
        send: async () => {
          const o = await api.overages(PERIOD.load);
          return o.customers !== null && o.customers.length === overIds.length && o.customers.every((c, i) => c.customerId === overIds[i]);
        },
      },
      {
        id: "usage",
        perSecond: perSecond("usage"),
        send: async (i) => (await api.usage(customer((i * 7919) % W.customers), PERIOD.load)).status === 200,
      },
    ]);
    endSteady(paced.seconds);
    const final = totalsThrough(lastIndex);
    const finalSample = sample.map(([customerId]): [string, number] => [customerId, final.get(customerId) ?? 0]);
    const finalOverages = wantOverages.map((o) => ({ ...o, units: final.get(o.customerId) ?? 0 }));
    const afterSteady = await api.totals(PERIOD.load, finalSample);
    const steadyList = await eventually(() => api.overages(PERIOD.load), (o) => sameList(o.customers, finalOverages));
    const notServed = Object.entries(paced.failed).filter(([, n]) => n > 0);
    ctx.emit(
      "info",
      `Steady: ${Math.round(paced.seconds)} s at the stated rates (${Object.entries(paced.sent).map(([id, n]) => `${n} ${id}`).join(", ")}), furthest behind schedule ${paced.maxLagMs} ms`,
    );
    check(
      "func-steady-traffic-exact",
      "Under traffic at the stated rates every request is served, and the totals and the overage list are exact afterwards",
      "functional",
      3,
      t,
      notServed.length === 0 && afterSteady.ok && steadyList.ok,
      `${Math.round(paced.seconds)} s; not served: ${notServed.length ? notServed.map(([id, n]) => `${n}/${paced.sent[id]} ${id}`).join(", ") : "none"}; totals: ${describeWrong(afterSteady.wrong)}; overage list ${steadyList.ok ? "exact" : "wrong"}`,
    );

    // --- Nothing counted earlier has moved --------------------------------
    t = Date.now();
    // Only what was right when first read: a total that was already wrong
    // has been failed once, by the check that found it.
    const wasRight = (earlier: { wrong: Array<{ id: string }> }, expected: Array<[string, number]>) =>
      expected.filter(([id]) => !earlier.wrong.some((w) => w.id === id));
    const stable = await Promise.all([
      api.totals(PERIOD.march, wasRight(march, [[a, 7], [b, 10]])),
      api.totals(PERIOD.invalid, wasRight(afterInvalid, [[victim, 4]])),
      api.totals(PERIOD.retry, wasRight(firstSeen, [[retried, 13]])),
      api.totals(
        PERIOD.race,
        wasRight(raceTotals, [[twin, twinUnits], ...crowd.map((id): [string, number] => [id, crowdWant.get(id) ?? 0])]),
      ),
    ]);
    const moved = stable.flatMap((s) => s.wrong);
    const fullInvoice = await readInvoice(PERIOD.load);
    check(
      "fault-totals-stable",
      "Totals counted earlier are unchanged at the end of the run, and the month's invoice has all 10,000 customers",
      "fault",
      2,
      t,
      moved.length === 0 && fullInvoice !== null && fullInvoice.length === W.customers,
      `${describeWrong(moved)}; invoice lines: ${fullInvoice?.length ?? "none"}`,
    );

    const replay = [batchAt(0), batchAt(lastIndex - 1)];
    const carry: Carry = {
      sample: finalSample.map(([customerId, units]) => ({ customerId, units })),
      overages: finalOverages,
      replay,
      replayTotals: replay
        .flatMap((batch) => [...new Set(batch.events.map((e) => e.customerId))])
        .map((customerId): [string, number] => [customerId, final.get(customerId) ?? 0]),
      runId,
    };
    return { checks, latency, workloadOps: W.batches, carry };
  },

  async afterRestart(ctx: RestartContext, carried: unknown): Promise<CheckResult[]> {
    const carry = carried as Carry;
    const api = client(ctx.baseUrl);
    const checks: CheckResult[] = [];

    let t = Date.now();
    const survived = await api.totals(PERIOD.load, carry.sample.map((s): [string, number] => [s.customerId, s.units]));
    checks.push({
      id: "restart-usage-survives",
      name: "Every sampled total is the same after the app restarts",
      category: "fault",
      weight: 4,
      passed: survived.ok,
      durationMs: Date.now() - t,
      detail: describeWrong(survived.wrong),
    });

    t = Date.now();
    const list = await eventually(() => api.overages(PERIOD.load), (o) => sameList(o.customers, carry.overages));
    checks.push({
      id: "restart-overages-survive",
      name: "The overage list is the same after the app restarts",
      category: "fault",
      weight: 2,
      passed: list.ok,
      durationMs: Date.now() - t,
      detail: list.ok ? "exact" : `${list.value.customers?.length ?? `status ${list.value.status}`} entries, want ${carry.overages.length}`,
    });

    t = Date.now();
    const replays = [];
    for (const batch of carry.replay) replays.push(await api.batch(batch));
    // Give a late, wrong count time to land before looking.
    await sleep(W.settleMs);
    const unchanged = await api.totals(PERIOD.load, carry.replayTotals);
    checks.push({
      id: "restart-duplicate-refused",
      name: "A batch counted before the restart is still refused after it",
      category: "fault",
      weight: 4,
      passed: replays.every((r) => r.status === 200 && r.data.duplicate === true && r.data.accepted === 0) && unchanged.ok,
      durationMs: Date.now() - t,
      detail: `responses=${JSON.stringify(replays.map((r) => r.data))}; totals of the 40 customers in them: ${describeWrong(unchanged.wrong)}`,
    });

    t = Date.now();
    const late = `${carry.runId}-after-restart`;
    const sent = await api.batch({
      batchId: `${carry.runId}-restart-new`,
      events: [
        { customerId: late, units: 6, ts: `${PERIOD.restart}-01T00:00:00Z` },
        { customerId: carry.sample[0].customerId, units: 5, ts: `${PERIOD.load}-28T00:00:00Z` },
      ],
    });
    const counted = await api.totals(PERIOD.restart, [[late, 6]]);
    const added = await api.totals(PERIOD.load, [[carry.sample[0].customerId, carry.sample[0].units + 5]]);
    checks.push({
      id: "restart-still-counts",
      name: "After the restart a new batch is added to the totals that were already there",
      category: "fault",
      weight: 2,
      passed: sent.status === 200 && sent.data.duplicate === false && counted.ok && added.ok,
      durationMs: Date.now() - t,
      detail: `status=${sent.status} new customer: ${describeWrong(counted.wrong)}; existing customer: ${describeWrong(added.wrong)}`,
    });

    // --- Killed in the middle of ingest ---------------------------------
    // A restart gives the app seconds of quiet first. A crash does not: the
    // process is gone between one batch and the next. What was acknowledged
    // has to be there afterwards, because the gateway that got the answer
    // will not send it again.
    t = Date.now();
    const batches = Array.from({ length: W.crashBatches }, (_, i) => crashBatch(i, carry.runId));
    const acknowledged = new Set<number>();
    const sentBefore = new Set<number>();
    let nextToSend = 0;
    let killed = false;
    const senders = Array.from({ length: W.crashConcurrency }, async () => {
      while (!killed && nextToSend < batches.length) {
        const i = nextToSend++;
        sentBefore.add(i);
        const r = await api.batch(batches[i]);
        // An answer that arrives after the kill was cut off on the way; only one read in full counts.
        if (r.status === 200 && r.data.duplicate === false) acknowledged.add(i);
      }
    });
    while (acknowledged.size < W.crashAfterAcks && nextToSend < batches.length) await sleep(1);
    killed = true;
    let crashedUrl: string | undefined;
    let crashError = "";
    try {
      crashedUrl = await ctx.crash();
    } catch (err) {
      crashError = err instanceof Error ? err.message : String(err);
    }
    await Promise.all(senders);

    if (!crashedUrl) {
      for (const [id, name, weight] of [
        ["crash-acknowledged-kept", "A batch acknowledged before the app was killed is still counted, and still refused, when it comes back", 4],
        ["crash-resend-exact", "After a kill, once every batch has been sent again the totals are exact", 3],
      ] as const) {
        checks.push({
          id,
          name,
          category: "fault",
          weight,
          passed: false,
          durationMs: Date.now() - t,
          detail: `the app did not come back after being killed: ${crashError.slice(0, 300)}`,
        });
      }
      return checks;
    }

    const after = client(crashedUrl);
    const acked = [...acknowledged].sort((a, b) => a - b);
    // Sent and not answered: the app may have counted these or not. Either is right.
    const inFlight = [...sentBefore].filter((i) => !acknowledged.has(i));
    const atLeast = sumByCustomer(acked.map((i) => batches[i]));
    const atMost = sumByCustomer([...acked, ...inFlight].map((i) => batches[i]));
    const crashCustomers = Array.from({ length: W.crashCustomers }, (_, n) => `${carry.runId}-crash-${n}`);
    const readAll = () => Promise.all(crashCustomers.map((id) => after.usage(id, PERIOD.crash)));
    const within = (values: Array<{ units: number }>) =>
      values.every((v, n) => v.units >= (atLeast.get(crashCustomers[n]) ?? 0) && v.units <= (atMost.get(crashCustomers[n]) ?? 0));
    const kept = await eventually(readAll, within);
    const lost = crashCustomers
      .map((id, n) => ({ id, want: atLeast.get(id) ?? 0, most: atMost.get(id) ?? 0, got: kept.value[n].units }))
      .filter((r) => !(r.got >= r.want && r.got <= r.most));

    // What a gateway does next: everything it has no answer for goes again.
    // Here everything goes again, answered or not, so the ids are tested too.
    const resent = await inParallel(batches, W.crashConcurrency, (batch) => after.batch(batch));
    const notRefused = acked.filter((i) => !(resent[i].status === 200 && resent[i].data.duplicate === true && resent[i].data.accepted === 0));
    checks.push({
      id: "crash-acknowledged-kept",
      name: "A batch acknowledged before the app was killed is still counted, and still refused, when it comes back",
      category: "fault",
      weight: 4,
      passed: lost.length === 0 && notRefused.length === 0,
      durationMs: Date.now() - t,
      detail: `killed with ${acked.length} batches acknowledged and ${inFlight.length} in flight; customers outside what those allow: ${
        lost.length === 0
          ? "none"
          : `${lost.length}, e.g. ${lost
              .slice(0, 3)
              .map((r) => `${r.id} has ${r.got}, acknowledged ${r.want}${r.most > r.want ? ` (up to ${r.most} with those in flight)` : ""}`)
              .join("; ")}`
      }; acknowledged batches accepted a second time: ${notRefused.length}`,
    });

    t = Date.now();
    const unanswered = resent.filter((r) => r.status !== 200).length;
    await sleep(W.settleMs);
    const exact = await after.totals(PERIOD.crash, [...sumByCustomer(batches)]);
    checks.push({
      id: "crash-resend-exact",
      name: "After a kill, once every batch has been sent again the totals are exact",
      category: "fault",
      weight: 3,
      passed: unanswered === 0 && exact.ok,
      durationMs: Date.now() - t,
      detail: `${batches.length} batches sent again, ${unanswered} not answered 200; totals of the ${W.crashCustomers} customers: ${describeWrong(exact.wrong)}`,
    });

    return checks;
  },
};

export default usageMeteringTask;
