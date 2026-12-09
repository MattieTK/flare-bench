/**
 * The numbers the design turns on. Each is here because getting it wrong
 * is a way to fail: too few shards and one object is sent more than it can
 * take, no memory of "sold out" and the allocator is asked on every claim
 * after the drop has gone, which is most claims.
 */

/**
 * Objects a drop's claims are spread over, by buyer. At 20,000 claims a
 * second each sees about 310, a third of what one object is documented to
 * take.
 */
export const SHARDS = 64;

/**
 * The most units a shard is handed beyond what it asked for. While a drop
 * has plenty left a shard goes back to the allocator once every few hundred
 * claims, not once a claim.
 */
export const LEASE_MAX = 512;

/** How long a shard goes on answering "sold out" without asking the allocator again. */
export const SOLD_OUT_MEMORY_MS = 1000;

/** How long a Worker isolate reuses what it last read of a drop's availability. */
export const AVAILABILITY_MEMORY_MS = 1000;

/**
 * How long a shard waits before telling the allocator that its counts
 * changed or that units came back. One message carries everything that
 * happened in the meantime, so a shard sends two a second at most.
 */
export const REPORT_DELAY_MS = 500;

/** Whether the allocator takes back what shards hold unclaimed before it says a drop has sold out. */
export const RECALL = false;
