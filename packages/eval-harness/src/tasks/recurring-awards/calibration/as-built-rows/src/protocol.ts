/** An entry as the API returns it in an account's history. */
export interface EntryView {
  seq: number;
  entryId: string;
  amount: number;
  /** The account's balance once this entry had been applied. */
  balance: number;
}

export type PostResult =
  | { ok: true; entry: EntryView; duplicate: boolean }
  | { ok: false; error: "insufficient_points"; balance: number }
  | { ok: false; error: "entry_conflict" };

export interface AccountView {
  balance: number;
  /** How many entries the account has, which is also the seq of its last one. */
  entries: number;
  /** How many awards are waiting for their time. */
  pending: number;
}

export interface EntriesPage {
  entries: EntryView[];
  /** The `after` to ask for the next page with, or null when this was the last. */
  next: number | null;
}

/** An award waiting for its time. */
export interface AwardView {
  awardId: string;
  amount: number;
  /** When it is due, in milliseconds since the epoch; for a recurring award, when its first occurrence is. */
  at: number;
  /** For a recurring award: the milliseconds between occurrences. Absent for a one-off. */
  every?: number;
  /** For a recurring award: how many occurrences it has. Absent for a one-off. */
  times?: number;
  /** For a recurring award: how many of its occurrences have been applied. Absent for a one-off. */
  applied?: number;
}

/** How a recurring award repeats. */
export interface Repeat {
  every: number;
  times: number;
}

export type ScheduleResult =
  | { ok: true; award: AwardView; status: "pending" | "applied"; duplicate: boolean }
  | { ok: false; error: "award_conflict" };

/** An applied award as the feed announces it. */
export interface FeedItem {
  n: number;
  accountId: string;
  entryId: string;
  amount: number;
}

export interface FeedPage {
  items: FeedItem[];
  /** The `after` to ask for the next page with, or null when this was the last. */
  next: number | null;
}

export const MAX_AMOUNT = 1_000_000;
export const MAX_PAGE = 100;
export const DEFAULT_PAGE = 50;
export const MAX_FEED_PAGE = 500;
export const DEFAULT_FEED_PAGE = 100;
/** The start of the year 2100. */
export const MAX_AT = 4_102_444_800_000;

export const MIN_EVERY = 1_000;
/** A leap year. */
export const MAX_EVERY = 31_622_400_000;
export const MIN_TIMES = 2;
export const MAX_TIMES = 120;

/** The entry an applied award makes. Entry ids sent by clients cannot contain a colon, so the two never meet. */
export const awardEntryId = (awardId: string) => `award:${awardId}`;

/**
 * Occurrence k (from 1) of a recurring award waits in the awards table under this id. Award ids
 * sent by clients cannot contain a colon, so it never meets one of theirs, and the build before
 * recurring awards, which applies an awards row as the entry `award:<row id>`, applies it as
 * exactly the entry the occurrence is meant to make: `award:<awardId>:<k>`.
 */
export const occurrenceId = (awardId: string, k: number) => `${awardId}:${k}`;
