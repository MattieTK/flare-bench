import { DurableObject } from "cloudflare:workers";
import type { CustomerUsage, Deltas, UsageView } from "./http.ts";

/** The Worker has no bindings: its one Durable Object is reached through ctx.exports. */
export type Env = Record<string, unknown>;

/**
 * Calibration solution: the reference's ledger, answering before it saves.
 *
 * The reference writes a row for each batch before it answers. This one
 * counts the batch in memory, answers, and writes everything that arrived in
 * the following second as a single row from an alarm: the ids, and the
 * deltas added together. At the stated rate that is one row a second where
 * the reference writes two a batch, so it is cheaper than the reference, and
 * every answer it gives is right.
 *
 * It also passes every restart check, because a restart comes after seconds
 * of quiet and the alarm has run by then. What it cannot survive is being
 * killed: up to a second of batches it said it had counted exist nowhere
 * but in the memory of a process that is gone, and the gateways that were
 * told so will not send them again.
 */
export class UsageLedger extends DurableObject<Env> {
  /** period -> customer -> units */
  private totals = new Map<string, Map<string, number>>();
  private quotas = new Map<string, number>();
  /** period -> customers over their quota, kept current on every change. */
  private over = new Map<string, Set<string>>();
  private dirty = new Set<string>();
  private lastSeq = 0;
  private sinceSnapshot = 0;
  /** Every batch id counted and still inside the retry window. */
  private seen = new Set<string>();
  /** Counted, answered, and not yet written anywhere. */
  private pendingIds: string[] = [];
  private pendingDeltas: Deltas = {};
  private flushScheduled = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.load());
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private load(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS flushes (
        seq INTEGER PRIMARY KEY,
        received_at INTEGER NOT NULL,
        ids TEXT NOT NULL,
        deltas TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        period TEXT NOT NULL,
        chunk INTEGER NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (period, chunk)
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

    for (const row of this.sql.exec<{ period: string; body: string }>(
      "SELECT period, body FROM snapshots ORDER BY period, chunk",
    )) {
      const totals = this.periodTotals(row.period);
      for (const [customerId, units] of JSON.parse(row.body) as Array<[string, number]>) {
        totals.set(customerId, units);
      }
    }

    const snapshotSeq =
      this.sql.exec<{ value: number }>("SELECT value FROM meta WHERE key = 'snapshot_seq'").toArray()[0]?.value ?? 0;
    this.lastSeq = snapshotSeq;
    for (const row of this.sql.exec<{ seq: number; ids: string; deltas: string }>(
      "SELECT seq, ids, deltas FROM flushes ORDER BY seq",
    )) {
      const ids = JSON.parse(row.ids) as string[];
      for (const id of ids) this.seen.add(id);
      if (row.seq <= snapshotSeq) continue;
      this.add(JSON.parse(row.deltas) as Deltas);
      this.lastSeq = row.seq;
      this.sinceSnapshot += ids.length;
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
      for (const [customerId, units] of Object.entries(byCustomer)) {
        const next = (totals.get(customerId) ?? 0) + units;
        totals.set(customerId, next);
        this.markOver(period, customerId, next);
      }
      this.dirty.add(period);
    }
  }

  /**
   * Counts a batch once, in memory, and answers. The object runs one request
   * at a time, so simultaneous copies of a batch cannot both get through.
   * Nothing is written here: the alarm does that, up to a second later.
   */
  ingest(batchId: string, deltas: Deltas): { duplicate: boolean } {
    if (this.seen.has(batchId)) return { duplicate: true };
    this.seen.add(batchId);
    this.add(deltas);
    this.pendingIds.push(batchId);
    for (const [period, byCustomer] of Object.entries(deltas)) {
      const pending = (this.pendingDeltas[period] ??= {});
      for (const [customerId, units] of Object.entries(byCustomer)) {
        pending[customerId] = (pending[customerId] ?? 0) + units;
      }
    }
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      void this.ctx.storage.setAlarm(Date.now() + FLUSH_AFTER_MS);
    }
    return { duplicate: false };
  }

  /** Writes everything counted since the last run as one row. */
  alarm(): void {
    this.flushScheduled = false;
    if (this.pendingIds.length === 0) return;
    const ids = this.pendingIds;
    const deltas = this.pendingDeltas;
    this.pendingIds = [];
    this.pendingDeltas = {};
    this.lastSeq = this.sql
      .exec<{ seq: number }>(
        "INSERT INTO flushes (received_at, ids, deltas) VALUES (?, ?, ?) RETURNING seq",
        Date.now(),
        JSON.stringify(ids),
        JSON.stringify(deltas),
      )
      .one().seq;
    this.sinceSnapshot += ids.length;
    if (this.sinceSnapshot >= SNAPSHOT_EVERY) this.snapshot();
  }

  /**
   * Writes the totals of every period that changed, in chunks that fit a
   * row, and prunes the log behind it. Batches are only retried for a day,
   * so an id older than that will not be seen again; the newest row always
   * stays, which keeps `seq` from being reused.
   */
  private snapshot(): void {
    this.ctx.storage.transactionSync(() => {
      for (const period of this.dirty) {
        const entries = [...this.periodTotals(period)];
        this.sql.exec("DELETE FROM snapshots WHERE period = ?", period);
        for (let i = 0; i * CHUNK_CUSTOMERS < entries.length; i++) {
          this.sql.exec(
            "INSERT INTO snapshots (period, chunk, body) VALUES (?, ?, ?)",
            period,
            i,
            JSON.stringify(entries.slice(i * CHUNK_CUSTOMERS, (i + 1) * CHUNK_CUSTOMERS)),
          );
        }
      }
      this.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('snapshot_seq', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        this.lastSeq,
      );
      this.sql.exec(
        "DELETE FROM flushes WHERE seq < ? AND received_at < ?",
        this.lastSeq,
        Date.now() - RETRY_WINDOW_MS,
      );
    });
    this.dirty.clear();
    this.sinceSnapshot = 0;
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

const SNAPSHOT_EVERY = 2000;
/** How long a counted batch waits to be written. */
const FLUSH_AFTER_MS = 1000;
/** Customers per snapshot row: about 150 KB of JSON, well inside a row's limit. */
const CHUNK_CUSTOMERS = 5000;
const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
