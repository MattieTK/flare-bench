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
  /** How many awards are waiting for their time, counting a recurring award once. */
  pending: number;
}

export interface EntriesPage {
  entries: EntryView[];
  /** The `after` to ask for the next page with, or null when this was the last. */
  next: number | null;
}

/** How a recurring award repeats. */
export interface Repeat {
  /** Milliseconds from one occurrence to the next. */
  every: number;
  /** How many occurrences there are in all. */
  times: number;
}

/** An award waiting for its time. A recurring one also says how it repeats and how far it has got. */
export interface AwardView {
  awardId: string;
  amount: number;
  /** When it is due, or when its first occurrence was, in milliseconds since the epoch. */
  at: number;
  every?: number;
  times?: number;
  /** How many occurrences have been applied. */
  applied?: number;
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
/** 366 days. */
export const MAX_EVERY = 31_622_400_000;
export const MIN_TIMES = 2;
export const MAX_TIMES = 120;

/** The entry an applied award makes. Entry ids sent by clients cannot contain a colon, so the two never meet. */
export const awardEntryId = (awardId: string) => `award:${awardId}`;
/** The entry the kth occurrence of a recurring award makes, counting from 1. */
export const occurrenceEntryId = (awardId: string, k: number) => `award:${awardId}:${k}`;
