/**
 * The decisions in this design that are each one value. The calibration
 * solutions are this project with one of them changed.
 */

/**
 * What an account brings over from the old ledger the first time it is used.
 * Its entries are its balance, its history and what recognises a repeat.
 */
export const BRING_OVER: "entries" | "balance" | "nothing" = "entries";

/**
 * Whether an account's other requests wait while it is brought over. What
 * comes over is taken as the account's state, which is only true if nothing
 * else has touched the account in the meantime.
 */
export const WAIT = true;

/**
 * Whether the old ledger is asked again once an account has been brought
 * over. It has nothing more to say: nothing writes to it.
 */
export const ASK_AGAIN = false;

/**
 * Whether accounts are moved without being asked for. Moved only on first
 * use, every account not yet used keeps the old ledger in its path, and on
 * the first of a month that is half of the traffic as it begins.
 */
export const MOVE_UNASKED = true;

/**
 * How many accounts the old ledger sends to their new homes at a time, and
 * how often. 2 million accounts in 8 hours is 70 a second; this is up to 200.
 */
export const MOVE_BATCH = 1_000_000;
export const MOVE_EVERY_MS = 200;

/** Entries asked of the old ledger at a time. */
export const EXPORT_PAGE = 500;
