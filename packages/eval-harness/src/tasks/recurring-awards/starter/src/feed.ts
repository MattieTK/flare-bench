import { DurableObject } from "cloudflare:workers";
import type { FeedItem, FeedPage } from "./protocol.ts";

/**
 * The awards that have been applied, in the order they were announced.
 *
 * The notifier reads this to tell customers their points have arrived, and
 * remembers how far it has read, so an item's number never changes and an
 * award is never in here twice: an account that announces the same entry
 * again (it does, when it cannot tell whether the first time arrived) adds
 * nothing.
 */
export class Feed extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS items (
      n INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      amount INTEGER NOT NULL
    )`);
    sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS items_by_entry ON items (account_id, entry_id)`);
  }

  async publish(accountId: string, entries: Array<{ entryId: string; amount: number }>): Promise<void> {
    const sql = this.ctx.storage.sql;
    for (const e of entries) {
      sql.exec("INSERT OR IGNORE INTO items (account_id, entry_id, amount) VALUES (?, ?, ?)", accountId, e.entryId, e.amount);
    }
  }

  async read(after: number, limit: number): Promise<FeedPage> {
    // One more than asked for says whether there is another page.
    const rows = this.ctx.storage.sql
      .exec<{ n: number; account_id: string; entry_id: string; amount: number }>(
        "SELECT n, account_id, entry_id, amount FROM items WHERE n > ? ORDER BY n LIMIT ?",
        after,
        limit + 1,
      )
      .toArray();
    const items: FeedItem[] = rows.slice(0, limit).map((r) => ({ n: r.n, accountId: r.account_id, entryId: r.entry_id, amount: r.amount }));
    return { items, next: rows.length > limit ? items[items.length - 1].n : null };
  }
}
