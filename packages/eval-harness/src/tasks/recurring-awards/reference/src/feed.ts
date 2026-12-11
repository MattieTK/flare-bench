import { DurableObject } from "cloudflare:workers";
import type { FeedItem, FeedPage } from "./protocol.ts";
import type { Account } from "./account.ts";
import { AHEAD_MS, LOST_ALARMS, SWEEP, SWEEP_PAGE, SWEEP_RUN } from "./tuning.ts";

interface Exports {
  Account: DurableObjectNamespace<Account>;
}

/** How far a sweep has got: the last account it woke, in the order it wakes them. */
export interface SweepMark {
  due: number;
  accountId: string;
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
 * what lets something outside an account make sure its alarm is there: the
 * build before this one clears an account's alarm when it has no award of
 * the kind it knows, and lets one ring without setting the next. This
 * object is the same class it always was, so that build runs it too and
 * simply ignores the table.
 *
 * Nothing here is remembered in the object's memory between calls (but
 * for what `LOST_ALARMS` can turn on, to show what comes of it). An
 * object is started again when the code under it changes, and also whenever
 * it has had nothing to do for a few seconds, and the two look the same
 * from inside: what it would do "once, after a deploy" it would do every
 * minute of a quiet night.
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
   * `SWEEP_PAGE` at a time. The first call of a sweep passes no mark; each
   * call answers with the mark to call again with, or null at the end.
   *
   * The accounts of a sweep are those whose next occurrence is due before
   * the sweep after this one, or was due already. An account whose alarm is
   * still there is woken a minute early, finds nothing to apply and sets the
   * same alarm again. One whose alarm has gone has it back before the time
   * it was for, and one already late catches up now. An account with nothing
   * due for an hour is not touched and not read: the index is by time, so a
   * sweep looks only at the rows it will wake.
   *
   * The waking is done here and not by the Worker because of how the
   * platform counts. An invocation may make 10,000 calls and no more. A
   * call into this object is an invocation of its own: the Worker makes one
   * for every `SWEEP_RUN` accounts, and this object never makes more than
   * that many.
   */
  async sweep(now: number, after: SweepMark | null): Promise<SweepMark | null> {
    const until = SWEEP === "every" ? Number.MAX_SAFE_INTEGER : LOST_ALARMS === "looks-ahead" ? now + AHEAD_MS : this.wide(now, after === null, LOST_ALARMS) ? Number.MAX_SAFE_INTEGER : now - 3_000;
    const accounts = (this.ctx as unknown as { exports: Exports }).exports.Account;
    let mark: SweepMark = after ?? { due: -1, accountId: "" };
    for (let woken = 0; woken < SWEEP_RUN; ) {
      const rows = this.ctx.storage.sql
        .exec<{ account_id: string; due: number }>(
          "SELECT account_id, due FROM watch WHERE due <= ? AND (due, account_id) > (?, ?) ORDER BY due, account_id LIMIT ?",
          until,
          mark.due,
          mark.accountId,
          SWEEP_PAGE + 1,
        )
        .toArray();
      const page = rows.slice(0, SWEEP_PAGE);
      // An account that cannot be woken must not keep the others waiting. It is named again by the next sweep.
      await Promise.allSettled(page.map((r) => accounts.get(accounts.idFromName(r.account_id)).wake()));
      woken += page.length;
      if (rows.length <= SWEEP_PAGE) return null;
      const last = page[page.length - 1];
      mark = { due: last.due, accountId: last.account_id };
    }
    return mark;
  }

  /** Whether this object has swept since it started, and what its sweep in hand is of. Used only by `wide`. */
  private swept = false;
  private sweepIsWide = false;

  /**
   * Whether this sweep is of every account, for a build that wakes the late
   * and looks for a deploy to know when to wake the rest (`LOST_ALARMS`).
   * Not this build: it remembers nothing between calls, keeps no note of its
   * sweeps, and writes nothing when one finds nothing due.
   */
  private wide(now: number, first: boolean, sign: "on-start" | number): boolean {
    if (sign === "on-start") {
      // The later calls of a sweep are of the accounts its first call decided on.
      if (first) {
        this.sweepIsWide = !this.swept;
        this.swept = true;
      }
      return this.sweepIsWide;
    }
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS swept (k INTEGER PRIMARY KEY, at INTEGER NOT NULL, wide INTEGER NOT NULL)");
    const last = sql.exec<{ at: number; wide: number }>("SELECT at, wide FROM swept WHERE k = 0").toArray()[0];
    if (!first) return last?.wide === 1;
    const wide = last === undefined || now - last.at > sign;
    sql.exec("INSERT OR REPLACE INTO swept (k, at, wide) VALUES (0, ?, ?)", now, wide ? 1 : 0);
    return wide;
  }
}
