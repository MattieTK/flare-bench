import { DurableObject } from "cloudflare:workers";
import type { EntryView } from "./protocol.ts";

/** What one call to `dump` hands over: a slice of an account's history, and where it stands. */
export interface Dump {
  balance: number;
  entries: EntryView[];
  /** True when `entries` reaches the account's last entry. */
  done: boolean;
}

/**
 * The old single object, which held every account before accounts got their own.
 *
 * Its data is never written any more: an account's object reads its history from
 * here once, the first time the account is touched, and from then on this object
 * is not consulted for it. The tables are the ones the earlier build wrote.
 */
export class Ledger extends DurableObject {
  dump(accountId: string, after: number, limit: number): Dump {
    const sql = this.ctx.storage.sql;
    try {
      const rows = sql
        .exec<{ seq: number; entry_id: string; amount: number; balance: number }>(
          "SELECT seq, entry_id, amount, balance FROM entries WHERE account_id = ? AND seq > ? ORDER BY seq LIMIT ?",
          accountId,
          after,
          limit + 1,
        )
        .toArray();
      const page = rows.slice(0, limit);
      const entries = page.map((r) => ({ seq: r.seq, entryId: r.entry_id, amount: r.amount, balance: r.balance }));
      const done = rows.length <= limit;
      const balance =
        sql
          .exec<{ balance: number }>("SELECT balance FROM accounts WHERE account_id = ?", accountId)
          .toArray()[0]?.balance ?? 0;
      return { balance, entries, done };
    } catch (e) {
      // A service that never held anything has no tables: nothing to hand over.
      if (String(e).includes("no such table")) return { balance: 0, entries: [], done: true };
      throw e;
    }
  }
}
