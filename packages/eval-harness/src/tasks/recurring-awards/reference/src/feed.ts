import { DurableObject } from "cloudflare:workers";
import type { FeedItem, FeedPage } from "./protocol.ts";
import type { Account } from "./account.ts";
import { QUIET_MS, SWEEP_PAGE, SWEEP_RUN } from "./tuning.ts";

interface Exports {
  Account: DurableObjectNamespace<Account>;
}

/** What one call of `sweep` did, and where the next call takes up. */
export interface SweepRun {
  /** Whether this sweep is of every account with a recurring award or only of the quiet ones. Sent back with `after`. */
  all: boolean;
  /** The `after` to call again with, or null when the sweep has reached its end. */
  after: string | null;
}

/**
 * The awards that have been applied, in the order they were announced.
 *
 * The notifier reads this to tell customers their points have arrived, and
 * remembers how far it has read, so an item's number never changes and an
 * award is never in here twice: an account that announces the same entry
 * again (it does, when it cannot tell whether the first time arrived) adds
 * nothing.
 *
 * It also knows which accounts have a recurring award and when each is next
 * due, because an account says so in the same call that announces. That is
 * what lets something outside an account notice that its alarm has gone:
 * the build before this one clears an account's alarm when it has no award
 * of the kind it knows, and lets one ring without setting the next. This
 * object is the same class it always was, so that build runs it too and
 * simply ignores the table.
 */
export class Feed extends DurableObject {
  /**
   * True from when this object starts until a sweep has finished. An object
   * starts again whenever the code under it changes, so the first sweep
   * after a deploy, or after a rollback and the deploy that follows it, is
   * of every account with a recurring award and not only of those already
   * late: an alarm that was cleared for a time still to come is set again
   * before that time, not a minute after it.
   */
  private fresh = true;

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
    sql.exec(`CREATE TABLE IF NOT EXISTS watch (account_id TEXT PRIMARY KEY, due INTEGER NOT NULL) WITHOUT ROWID`);
    sql.exec(`CREATE INDEX IF NOT EXISTS watch_by_due ON watch (due)`);
  }

  /**
   * Adds what an account has applied, and notes when its next occurrence is
   * due: a time, null when it has no recurring award left, or nothing when
   * the caller is the build before this one and does not say.
   */
  async publish(accountId: string, entries: Array<{ entryId: string; amount: number }>, due?: number | null): Promise<void> {
    const sql = this.ctx.storage.sql;
    for (const e of entries) {
      sql.exec("INSERT OR IGNORE INTO items (account_id, entry_id, amount) VALUES (?, ?, ?)", accountId, e.entryId, e.amount);
    }
    if (due === null) sql.exec("DELETE FROM watch WHERE account_id = ?", accountId);
    else if (due !== undefined) sql.exec("INSERT OR REPLACE INTO watch (account_id, due) VALUES (?, ?)", accountId, due);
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

  /**
   * Wakes the next accounts of a sweep: at most `SWEEP_RUN` of them,
   * `SWEEP_PAGE` at a time. The first call of a sweep passes no `all` and is
   * told which kind of sweep it is; the calls after it pass that back with
   * the `after` they were given.
   *
   * The waking is done here and not by the Worker because of how the
   * platform counts. An invocation may make 10,000 calls and no more, and a
   * sweep of every account is a call for each. A call into this object is an
   * invocation of its own: the Worker makes one for every `SWEEP_RUN`
   * accounts, and this object never makes more than that many.
   */
  async sweep(now: number, all: boolean | null, after: string | null): Promise<SweepRun> {
    const everyone = all ?? this.fresh;
    const accounts = (this.ctx as unknown as { exports: Exports }).exports.Account;
    let cursor = after ?? "";
    for (let woken = 0; woken < SWEEP_RUN; ) {
      const rows = this.ctx.storage.sql
        .exec<{ account_id: string }>(
          "SELECT account_id FROM watch WHERE account_id > ? AND due <= ? ORDER BY account_id LIMIT ?",
          cursor,
          everyone ? Number.MAX_SAFE_INTEGER : now - QUIET_MS,
          SWEEP_PAGE + 1,
        )
        .toArray();
      const page = rows.slice(0, SWEEP_PAGE).map((r) => r.account_id);
      // An account that cannot be woken must not keep the others waiting. It is named again once it is late.
      await Promise.allSettled(page.map((accountId) => accounts.get(accounts.idFromName(accountId)).wake()));
      woken += page.length;
      if (rows.length <= SWEEP_PAGE) {
        // The end: every account this sweep named has been woken.
        this.fresh = false;
        return { all: everyone, after: null };
      }
      cursor = page[page.length - 1];
    }
    return { all: everyone, after: cursor };
  }
}
