import type { CustomerUsage } from "./http.ts";

/**
 * Calibration solution: a month's invoice built with a query per customer.
 *
 * The answer is right, and on a laptop it comes back. In production a Worker
 * invocation may run 1,000 D1 queries; with 10,000 customers this runs
 * 10,001, and the invoice fails from the thousand-and-first on. Each query
 * reads one row through the primary key, so nothing about it is expensive
 * and the bill does not notice.
 */
export async function invoiceLines(db: D1Database, period: string): Promise<CustomerUsage[]> {
  const customers = (
    await db
      .prepare("SELECT customer_id AS customerId FROM usage WHERE period = ?1 AND units > 0 ORDER BY customer_id")
      .bind(period)
      .all<{ customerId: string }>()
  ).results;
  const line = db.prepare(
    `SELECT u.customer_id AS customerId, u.units AS units, q.monthly_units AS quota
     FROM usage u
     LEFT JOIN quotas q ON q.customer_id = u.customer_id
     WHERE u.customer_id = ?1 AND u.period = ?2`,
  );
  const lines: CustomerUsage[] = [];
  for (const { customerId } of customers) {
    const row = await line.bind(customerId, period).first<CustomerUsage>();
    if (row) lines.push(row);
  }
  return lines;
}
