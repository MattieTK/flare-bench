/**
 * The decisions this build could have made differently. The calibration
 * solutions are this build with one of them changed.
 */

/**
 * The number the account's storage is stamped with. The build this one
 * replaces refuses storage stamped higher than 1, and it may be put back.
 * The tables this build adds are ones it never reads, so there is nothing
 * for it to refuse and the number stays.
 */
export const SCHEMA: number = 1;

/**
 * What wakes an account whose alarm was lost. `"cron"`: the Worker, once a
 * minute, for the accounts the feed says have an occurrence coming or
 * overdue. `"nothing"`: an account that loses its alarm waits until
 * somebody asks for it.
 */
export const WAKE: "cron" | "nothing" = "nothing";

/**
 * What happens to occurrences whose time passed while nothing applied them.
 * `"each"`: every one becomes an entry, oldest first. `"latest"`: the most
 * recent does and the ones before it are passed over.
 */
export const MISSED: "each" | "latest" = "each";

/**
 * When an account next looks at its awards. `"when-due"`: at the time of the
 * earliest. Any other value is a number of milliseconds: it looks that often
 * for as long as it has a recurring award, due or not.
 */
export const LOOK: "when-due" | number = "when-due";

/**
 * Which accounts the sweep wakes. `"due"`: those with an occurrence due
 * before the sweep after this one, or due already. `"every"`: every account
 * with a recurring award, every minute, however far off its next occurrence.
 */
export const SWEEP: "due" | "every" = "due";

/**
 * How far ahead a sweep looks. Sweeps are a minute apart; the rest is for a
 * sweep that starts late, so that no occurrence falls between two of them.
 */
export const AHEAD_MS = 75_000;

/** How many accounts the feed wakes together. */
export const SWEEP_PAGE = 50;

/**
 * How many accounts one call to the feed wakes before it answers. An
 * invocation may make 10,000 calls out and no more, and there are about
 * 40,000 accounts with a recurring award: a sweep of all of them from one
 * invocation would stop a quarter of the way through, every time it was
 * tried.
 */
export const SWEEP_RUN = 2_000;
