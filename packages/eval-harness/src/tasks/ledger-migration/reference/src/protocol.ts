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
}

export interface EntriesPage {
  entries: EntryView[];
  /** The `after` to ask for the next page with, or null when this was the last. */
  next: number | null;
}

export const MAX_AMOUNT = 1_000_000;
export const MAX_PAGE = 100;
export const DEFAULT_PAGE = 50;
