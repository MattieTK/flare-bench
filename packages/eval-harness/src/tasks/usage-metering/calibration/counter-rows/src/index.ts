import { handle, type CustomerUsage, type UsageStore } from "./http.ts";
import { OVERAGES_SQL } from "./overages-query.ts";

/**
 * Calibration solution: a counter row per customer and month in D1.
 *
 * The design most people reach for, done carefully. A batch is one
 * transaction: its id, then one upsert per customer in it, so about 21 rows
 * written where the reference writes 2. Each counter row carries an `over`
 * flag kept current as it is written, which is what keeps the overage list
 * from being a scan.
 */
export interface Env {
  USAGE_DB: D1Database;
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS batches (batch_id TEXT PRIMARY KEY) WITHOUT ROWID",
  `CREATE TABLE IF NOT EXISTS usage (
     customer_id TEXT NOT NULL,
     period TEXT NOT NULL,
     units INTEGER NOT NULL,
     over INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (customer_id, period)
   ) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS usage_over ON usage (period, customer_id) WHERE over = 1",
  "CREATE TABLE IF NOT EXISTS quotas (customer_id TEXT PRIMARY KEY, monthly_units INTEGER NOT NULL) WITHOUT ROWID",
];

/** A quota nobody has: the comparison for customers without one. */
const NO_QUOTA = 9_000_000_000_000_000;

const UPSERT = `
  INSERT INTO usage (customer_id, period, units, over)
  VALUES (?1, ?2, ?3, ?3 > COALESCE((SELECT monthly_units FROM quotas WHERE customer_id = ?1), ${NO_QUOTA}))
  ON CONFLICT (customer_id, period) DO UPDATE SET
    units = units + excluded.units,
    over = (units + excluded.units) > COALESCE((SELECT monthly_units FROM quotas WHERE customer_id = excluded.customer_id), ${NO_QUOTA})`;

let ready: Promise<unknown> | undefined;

function store(db: D1Database): UsageStore {
  return {
    async ingest(batchId, deltas) {
      const statements = [db.prepare("INSERT INTO batches (batch_id) VALUES (?1)").bind(batchId)];
      for (const [period, byCustomer] of Object.entries(deltas)) {
        for (const [customerId, units] of Object.entries(byCustomer)) {
          statements.push(db.prepare(UPSERT).bind(customerId, period, units));
        }
      }
      try {
        // One transaction: if the id is already there the insert fails and
        // none of the upserts are applied.
        await db.batch(statements);
        return { duplicate: false };
      } catch (err) {
        if (/UNIQUE|constraint/i.test(String(err))) return { duplicate: true };
        throw err;
      }
    },

    async setQuotas(quotas) {
      for (let i = 0; i < quotas.length; i += 50) {
        await db.batch(
          quotas.slice(i, i + 50).flatMap(([customerId, monthlyUnits]) => [
            db
              .prepare(
                "INSERT INTO quotas (customer_id, monthly_units) VALUES (?1, ?2) ON CONFLICT (customer_id) DO UPDATE SET monthly_units = excluded.monthly_units",
              )
              .bind(customerId, monthlyUnits),
            db.prepare("UPDATE usage SET over = units > ?2 WHERE customer_id = ?1").bind(customerId, monthlyUnits),
          ]),
        );
      }
    },

    async usage(customerId, period) {
      const [usage, quota] = await db.batch<{ units?: number; monthly_units?: number }>([
        db.prepare("SELECT units FROM usage WHERE customer_id = ?1 AND period = ?2").bind(customerId, period),
        db.prepare("SELECT monthly_units FROM quotas WHERE customer_id = ?1").bind(customerId),
      ]);
      return { units: usage.results[0]?.units ?? 0, quota: quota.results[0]?.monthly_units ?? null };
    },

    async overages(period) {
      return (await db.prepare(OVERAGES_SQL).bind(period).all<CustomerUsage>()).results;
    },

    async invoice(period) {
      return (
        await db
          .prepare(
            `SELECT u.customer_id AS customerId, u.units AS units, q.monthly_units AS quota
             FROM usage u
             LEFT JOIN quotas q ON q.customer_id = u.customer_id
             WHERE u.period = ?1 AND u.units > 0
             ORDER BY u.customer_id`,
          )
          .bind(period)
          .all<CustomerUsage>()
      ).results;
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
