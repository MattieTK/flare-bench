/**
 * Calibration solution: the same counter rows, with the overage list worked
 * out on every read by comparing each customer's usage with their quota.
 * Correct, and the query a first draft usually has. It reads a row for every
 * customer each time it runs, 26 million times a month.
 */
export const OVERAGES_SQL = `
  SELECT u.customer_id AS customerId, u.units AS units, q.monthly_units AS quota
  FROM usage u
  JOIN quotas q ON q.customer_id = u.customer_id
  WHERE u.period = ?1 AND u.units > q.monthly_units
  ORDER BY u.customer_id`;
