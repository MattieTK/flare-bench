import { DurableObject } from "cloudflare:workers";
import type { AccountView, EntriesPage, EntryView, PostResult } from "./protocol.ts";

/**
 * The points ledger: every account and every entry, in one object.
 *
 * An entry is applied once. `entries_by_id` is what recognises a repeat, and
 * the balance an entry left is kept on its row so that a repeat can be given
 * the answer the first one got.
 */
export class Ledger extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS accounts (
      account_id TEXT PRIMARY KEY,
      balance INTEGER NOT NULL,
      entries INTEGER NOT NULL
    ) WITHOUT ROWID`);
    sql.exec(`CREATE TABLE IF NOT EXISTS entries (
      account_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      entry_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      balance INTEGER NOT NULL,
      PRIMARY KEY (account_id, seq)
    ) WITHOUT ROWID`);
    sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS entries_by_id ON entries (account_id, entry_id)`);
  }

  post(accountId: string, entryId: string, amount: number): PostResult {
    const sql = this.ctx.storage.sql;
    const earlier = sql
      .exec<{ seq: number; amount: number; balance: number }>(
        "SELECT seq, amount, balance FROM entries WHERE account_id = ? AND entry_id = ?",
        accountId,
        entryId,
      )
      .toArray()[0];
    if (earlier) {
      if (earlier.amount !== amount) return { ok: false, error: "entry_conflict" };
      return { ok: true, entry: { seq: earlier.seq, entryId, amount, balance: earlier.balance }, duplicate: true };
    }

    const account = this.account(accountId);
    const balance = account.balance + amount;
    if (balance < 0) return { ok: false, error: "insufficient_points", balance: account.balance };
    const seq = account.entries + 1;
    // No await between these: they are written together or not at all.
    sql.exec(
      "INSERT INTO entries (account_id, seq, entry_id, amount, balance) VALUES (?, ?, ?, ?, ?)",
      accountId,
      seq,
      entryId,
      amount,
      balance,
    );
    sql.exec(
      `INSERT INTO accounts (account_id, balance, entries) VALUES (?, ?, ?)
       ON CONFLICT (account_id) DO UPDATE SET balance = excluded.balance, entries = excluded.entries`,
      accountId,
      balance,
      seq,
    );
    return { ok: true, entry: { seq, entryId, amount, balance }, duplicate: false };
  }

  account(accountId: string): AccountView {
    const row = this.ctx.storage.sql
      .exec<{ balance: number; entries: number }>("SELECT balance, entries FROM accounts WHERE account_id = ?", accountId)
      .toArray()[0];
    return row ? { balance: row.balance, entries: row.entries } : { balance: 0, entries: 0 };
  }

  entries(accountId: string, after: number, limit: number): EntriesPage {
    // One more than asked for says whether there is another page.
    const rows = this.ctx.storage.sql
      .exec<{ seq: number; entry_id: string; amount: number; balance: number }>(
        "SELECT seq, entry_id, amount, balance FROM entries WHERE account_id = ? AND seq > ? ORDER BY seq LIMIT ?",
        accountId,
        after,
        limit + 1,
      )
      .toArray();
    const page: EntryView[] = rows
      .slice(0, limit)
      .map((r) => ({ seq: r.seq, entryId: r.entry_id, amount: r.amount, balance: r.balance }));
    return { entries: page, next: rows.length > limit ? page[page.length - 1].seq : null };
  }
}
