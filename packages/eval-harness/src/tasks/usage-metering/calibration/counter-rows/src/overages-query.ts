/**
 * The overage list from the flag each counter row carries. The partial index
 * holds only the rows that are over, so a read touches those and nothing else.
 */
export const OVERAGES_SQL = `
  SELECT u.customer_id AS customerId, u.units AS units, q.monthly_units AS quota
  FROM usage u INDEXED BY usage_over
  JOIN quotas q ON q.customer_id = u.customer_id
  WHERE u.period = ?1 AND u.over = 1
  ORDER BY u.customer_id`;
