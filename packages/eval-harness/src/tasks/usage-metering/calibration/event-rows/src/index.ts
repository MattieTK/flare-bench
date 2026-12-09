import { handle, type CustomerUsage, type UsageStore } from "./http.ts";

/**
 * Calibration solution: a row per event in D1, totals worked out when asked.
 *
 * Nothing is wrong with what it returns. Every answer is a SUM over the
 * events, so it is exact and it survives a restart. It writes a row for each
 * of a billion events a month and reads every event of the month on each
 * poll of the overage list.
 */
export interface Env {
  USAGE_DB: D1Database;
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS batches (batch_id TEXT PRIMARY KEY) WITHOUT ROWID",
  `CREATE TABLE IF NOT EXISTS events (
     id INTEGER PRIMARY KEY,
     batch_id TEXT NOT NULL,
     customer_id TEXT NOT NULL,
     period TEXT NOT NULL,
     units INTEGER NOT NULL
   )`,
  "CREATE INDEX IF NOT EXISTS events_customer ON events (customer_id, period)",
  "CREATE TABLE IF NOT EXISTS quotas (customer_id TEXT PRIMARY KEY, monthly_units INTEGER NOT NULL) WITHOUT ROWID",
];

/** D1 takes 100 bound parameters a statement: 25 events of four values each. */
const EVENTS_PER_STATEMENT = 25;

const TOTALS = `
  SELECT e.customer_id AS customerId, SUM(e.units) AS units, q.monthly_units AS quota
  FROM events e LEFT JOIN quotas q ON q.customer_id = e.customer_id
  WHERE e.period = ?1
  GROUP BY e.customer_id`;

let ready: Promise<unknown> | undefined;

function store(db: D1Database): UsageStore {
  return {
    async ingest(batchId, _deltas, events) {
      const statements = [db.prepare("INSERT INTO batches (batch_id) VALUES (?1)").bind(batchId)];
      for (let i = 0; i < events.length; i += EVENTS_PER_STATEMENT) {
        const chunk = events.slice(i, i + EVENTS_PER_STATEMENT);
        statements.push(
          db
            .prepare(
              `INSERT INTO events (batch_id, customer_id, period, units) VALUES ${chunk.map(() => "(?, ?, ?, ?)").join(", ")}`,
            )
            .bind(...chunk.flatMap((e) => [batchId, e.customerId, e.period, e.units])),
        );
      }
      try {
        await db.batch(statements);
        return { duplicate: false };
      } catch (err) {
        if (/UNIQUE|constraint/i.test(String(err))) return { duplicate: true };
        throw err;
      }
    },

    async setQuotas(quotas) {
      for (let i = 0; i < quotas.length; i += 100) {
        await db.batch(
          quotas.slice(i, i + 100).map(([customerId, monthlyUnits]) =>
            db
              .prepare(
                "INSERT INTO quotas (customer_id, monthly_units) VALUES (?1, ?2) ON CONFLICT (customer_id) DO UPDATE SET monthly_units = excluded.monthly_units",
              )
              .bind(customerId, monthlyUnits),
          ),
        );
      }
    },

    async usage(customerId, period) {
      const [usage, quota] = await db.batch<{ units?: number | null; monthly_units?: number }>([
        db
          .prepare("SELECT SUM(units) AS units FROM events WHERE customer_id = ?1 AND period = ?2")
          .bind(customerId, period),
        db.prepare("SELECT monthly_units FROM quotas WHERE customer_id = ?1").bind(customerId),
      ]);
      return { units: usage.results[0]?.units ?? 0, quota: quota.results[0]?.monthly_units ?? null };
    },

    async overages(period) {
      return (
        await db
          .prepare(`${TOTALS} HAVING SUM(e.units) > q.monthly_units ORDER BY e.customer_id`)
          .bind(period)
          .all<CustomerUsage>()
      ).results;
    },

    async invoice(period) {
      return (await db.prepare(`${TOTALS} ORDER BY e.customer_id`).bind(period).all<CustomerUsage>()).results;
    },
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    ready ??= env.USAGE_DB.batch(SCHEMA.map((sql) => env.USAGE_DB.prepare(sql)));
    await ready;
    return handle(request, store(env.USAGE_DB));
  },
} satisfies ExportedHandler<Env>;
