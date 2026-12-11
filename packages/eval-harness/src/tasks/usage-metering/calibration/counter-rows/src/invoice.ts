import type { CustomerUsage } from "./http.ts";

/** A month's invoice lines in one query: every counter row of the month with its quota. */
export async function invoiceLines(db: D1Database, period: string): Promise<CustomerUsage[]> {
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
}
