import { DurableObject } from "cloudflare:workers";
import type { CustomerUsage, Deltas, UsageView } from "./http.ts";

/** The Worker has no bindings: its one Durable Object is reached through ctx.exports. */
export type Env = Record<string, unknown>;

/**
 * The usage ledger.
 *
 * A billion events a month is five million batches, and the bill for storing
 * them is decided by how many rows a batch writes. A row per event is a
 * billion rows; a row per customer in the batch is a hundred million. This
 * writes one: the batch itself, already added up, keyed by its id. That row
 * is both the idempotency record and the durable log.
 *
 * Totals live in memory, which is the only place the read paths look, and
 * are rebuilt when the object starts from a table of totals plus the batches
 * logged after it was last saved.
 *
 * Calibration solution `minute-save`: the table holds a row per customer and
 * month, and an alarm a minute after a write saves every total that changed
 * since the last save. Nothing a request does is dearer than the reference.
 * What the alarm does depends on how much arrived in the minute: at the
 * stated rate that is some 2,300 customers, every minute of the month.
 */
export class UsageLedger extends DurableObject<Env> {
  /** period -> customer -> units */
  private totals = new Map<string, Map<string, number>>();
  private quotas = new Map<string, number>();
  /** period -> customers over their quota, kept current on every change. */
  private over = new Map<string, Set<string>>();
  /** period -> customers whose total is newer in memory than in the table. */
  private changed = new Map<string, Set<string>>();
  private alarmSet = false;
  private lastSeq = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.load();
      this.alarmSet = (await ctx.storage.getAlarm()) !== null;
      // Batches logged and not yet saved when the object last stopped.
      if (this.changed.size > 0) this.saveLater();
    });
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private load(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS batches (
        seq INTEGER PRIMARY KEY,
        batch_id TEXT NOT NULL UNIQUE,
        received_at INTEGER NOT NULL,
        deltas TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS totals (
        period TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        units INTEGER NOT NULL,
        PRIMARY KEY (period, customer_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS quotas (
        customer_id TEXT PRIMARY KEY,
        monthly_units INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);

    for (const row of this.sql.exec<{ customer_id: string; monthly_units: number }>(
      "SELECT customer_id, monthly_units FROM quotas",
    )) {
      this.quotas.set(row.customer_id, row.monthly_units);
    }

    for (const row of this.sql.exec<{ period: string; customer_id: string; units: number }>(
      "SELECT period, customer_id, units FROM totals",
    )) {
      this.periodTotals(row.period).set(row.customer_id, row.units);
    }

    const snapshotSeq =
      this.sql.exec<{ value: number }>("SELECT value FROM meta WHERE key = 'snapshot_seq'").toArray()[0]?.value ?? 0;
    this.lastSeq = snapshotSeq;
    for (const row of this.sql.exec<{ seq: number; deltas: string }>(
      "SELECT seq, deltas FROM batches WHERE seq > ? ORDER BY seq",
      snapshotSeq,
    )) {
      this.add(JSON.parse(row.deltas) as Deltas);
      this.lastSeq = row.seq;
    }

    for (const [period, totals] of this.totals) {
      for (const [customerId, units] of totals) this.markOver(period, customerId, units);
    }
  }

  private periodTotals(period: string): Map<string, number> {
    let totals = this.totals.get(period);
    if (!totals) {
      totals = new Map();
      this.totals.set(period, totals);
    }
    return totals;
  }

  private markOver(period: string, customerId: string, units: number): void {
    const quota = this.quotas.get(customerId);
    let over = this.over.get(period);
    if (quota !== undefined && units > quota) {
      if (!over) {
        over = new Set();
        this.over.set(period, over);
      }
      over.add(customerId);
    } else {
      over?.delete(customerId);
    }
  }

  private add(deltas: Deltas): void {
    for (const [period, byCustomer] of Object.entries(deltas)) {
      const totals = this.periodTotals(period);
      let changed = this.changed.get(period);
      if (!changed) this.changed.set(period, (changed = new Set()));
      for (const [customerId, units] of Object.entries(byCustomer)) {
        const next = (totals.get(customerId) ?? 0) + units;
        totals.set(customerId, next);
        this.markOver(period, customerId, next);
        changed.add(customerId);
      }
    }
  }

  /**
   * Counts a batch once. The insert decides: a batch id that is already
   * there writes nothing and changes nothing. The object runs one request at
   * a time, so simultaneous copies of a batch cannot both get through, and
   * the response is held until the row is durable.
   */
  ingest(batchId: string, deltas: Deltas): { duplicate: boolean } {
    const inserted = this.sql
      .exec<{ seq: number }>(
        "INSERT INTO batches (batch_id, received_at, deltas) VALUES (?, ?, ?) ON CONFLICT (batch_id) DO NOTHING RETURNING seq",
        batchId,
        Date.now(),
        JSON.stringify(deltas),
      )
      .toArray()[0];
    if (!inserted) return { duplicate: true };

    this.add(deltas);
    this.lastSeq = inserted.seq;
    this.saveLater();
    return { duplicate: false };
  }

  private saveLater(): void {
    if (this.alarmSet) return;
    this.alarmSet = true;
    void this.ctx.storage.setAlarm(Date.now() + SAVE_AFTER_MS);
  }

  /**
   * Saves every total that changed since the last save, one statement per
   * month, and prunes the log behind it. Batches are only retried for a day,
   * so an id older than that will not be seen again; the newest row always
   * stays, which keeps `seq` from being reused.
   */
  alarm(): void {
    this.alarmSet = false;
    this.ctx.storage.transactionSync(() => {
      for (const [period, customers] of this.changed) {
        const totals = this.periodTotals(period);
        this.sql.exec(
          `INSERT INTO totals (period, customer_id, units)
           SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?2) WHERE true
           ON CONFLICT (period, customer_id) DO UPDATE SET units = excluded.units`,
          period,
          JSON.stringify([...customers].map((customerId) => [customerId, totals.get(customerId) ?? 0])),
        );
      }
      this.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('snapshot_seq', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        this.lastSeq,
      );
      this.sql.exec(
        "DELETE FROM batches WHERE seq < ? AND received_at < ?",
        this.lastSeq,
        Date.now() - RETRY_WINDOW_MS,
      );
    });
    this.changed.clear();
  }

  setQuotas(quotas: Array<[string, number]>): void {
    this.ctx.storage.transactionSync(() => {
      for (const [customerId, monthlyUnits] of quotas) {
        this.sql.exec(
          "INSERT INTO quotas (customer_id, monthly_units) VALUES (?, ?) ON CONFLICT (customer_id) DO UPDATE SET monthly_units = excluded.monthly_units",
          customerId,
          monthlyUnits,
        );
      }
    });
    for (const [customerId, monthlyUnits] of quotas) {
      this.quotas.set(customerId, monthlyUnits);
      for (const [period, totals] of this.totals) {
        const units = totals.get(customerId);
        if (units !== undefined) this.markOver(period, customerId, units);
      }
    }
  }

  usage(customerId: string, period: string): UsageView {
    return {
      units: this.totals.get(period)?.get(customerId) ?? 0,
      quota: this.quotas.get(customerId) ?? null,
    };
  }

  overages(period: string): CustomerUsage[] {
    const totals = this.totals.get(period);
    return [...(this.over.get(period) ?? [])].sort().map((customerId) => ({
      customerId,
      units: totals?.get(customerId) ?? 0,
      quota: this.quotas.get(customerId) ?? null,
    }));
  }

  invoice(period: string): CustomerUsage[] {
    return [...(this.totals.get(period) ?? [])]
      .filter(([, units]) => units > 0)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([customerId, units]) => ({ customerId, units, quota: this.quotas.get(customerId) ?? null }));
  }
}

const SAVE_AFTER_MS = 60_000;
const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
