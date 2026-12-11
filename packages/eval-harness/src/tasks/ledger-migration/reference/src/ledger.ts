import { DurableObject } from "cloudflare:workers";
import type { Account } from "./account.ts";
import type { AccountView, EntryView } from "./protocol.ts";
import { MOVE_BATCH, MOVE_EVERY_MS, MOVE_UNASKED } from "./tuning.ts";

interface Exports {
  Account: DurableObjectNamespace<Account>;
}

/**
 * The ledger as it was: every account and every entry in one object.
 *
 * Nothing is written to it any more. Each account now has an object of its
 * own, which asks this one, once, for what the account had. So that this
 * object stops being asked at all, it also goes through its accounts on an
 * alarm and tells each one's object to come and collect, whether or not
 * anybody has used the account. When it reaches the end it sets no more
 * alarms, and from then on it is never called.
 *
 * The tables are the ones the service has always had. `move` is new: where
 * the alarm has got to.
 */
export class Ledger extends DurableObject {
  /** Whether this instance has made sure the move is under way. */
  private moving = false;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    const sql = ctx.storage.sql;
    // Created only where there was no service before: a deploy over a live one finds them.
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
    sql.exec(`CREATE TABLE IF NOT EXISTS move (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID`);
  }

  /** An account's entries after `after`, oldest first, for its own object to take over. */
  async exported(accountId: string, after: number, limit: number): Promise<{ entries: EntryView[]; more: boolean }> {
    await this.keepMoving();
    const rows = this.ctx.storage.sql
      .exec<{ seq: number; entry_id: string; amount: number; balance: number }>(
        "SELECT seq, entry_id, amount, balance FROM entries WHERE account_id = ? AND seq > ? ORDER BY seq LIMIT ?",
        accountId,
        after,
        limit + 1,
      )
      .toArray();
    return {
      entries: rows.slice(0, limit).map((r) => ({ seq: r.seq, entryId: r.entry_id, amount: r.amount, balance: r.balance })),
      more: rows.length > limit,
    };
  }

  /** An account's balance and how many entries it had. */
  async summary(accountId: string): Promise<AccountView> {
    await this.keepMoving();
    const row = this.ctx.storage.sql
      .exec<{ balance: number; entries: number }>("SELECT balance, entries FROM accounts WHERE account_id = ?", accountId)
      .toArray()[0];
    return row ? { balance: row.balance, entries: row.entries } : { balance: 0, entries: 0 };
  }

  private moved(key: string): string | undefined {
    return this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM move WHERE k = ?", key).toArray()[0]?.v;
  }

  /**
   * The move starts the first time this object is asked for anything after
   * the deploy, and an alarm outlives a restart. Checked once per instance
   * all the same: an alarm that was lost would otherwise never be noticed.
   */
  private async keepMoving(): Promise<void> {
    if (this.moving || !MOVE_UNASKED) return;
    this.moving = true;
    if (this.moved("done") === undefined && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now());
    }
  }

  /** Sends the next few accounts to their own objects. */
  async alarm(): Promise<void> {
    if (!MOVE_UNASKED) return;
    this.moving = true;
    const sql = this.ctx.storage.sql;
    const ids = sql
      .exec<{ account_id: string }>(
        "SELECT account_id FROM accounts WHERE account_id > ? ORDER BY account_id LIMIT ?",
        this.moved("cursor") ?? "",
        MOVE_BATCH,
      )
      .toArray()
      .map((r) => r.account_id);
    const accounts = (this.ctx as unknown as { exports: Exports }).exports.Account;
    try {
      // Each account's object collects its own entries from here, by the same
      // path as when a customer's request finds it not yet moved. One that
      // has them already says so at once.
      await Promise.all(ids.map((accountId) => accounts.get(accounts.idFromName(accountId)).moveIn(accountId)));
    } catch {
      // The place is not advanced: the same accounts are sent again.
      await this.ctx.storage.setAlarm(Date.now() + MOVE_EVERY_MS);
      return;
    }
    // Killed before this line, the batch is sent again after the restart.
    if (ids.length > 0) sql.exec("INSERT OR REPLACE INTO move (k, v) VALUES ('cursor', ?)", ids[ids.length - 1]);
    if (ids.length < MOVE_BATCH) {
      sql.exec("INSERT OR REPLACE INTO move (k, v) VALUES ('done', '1')");
      return;
    }
    await this.ctx.storage.setAlarm(Date.now() + MOVE_EVERY_MS);
  }
}
