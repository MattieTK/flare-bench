import { DurableObject } from "cloudflare:workers";
import type { Ledger } from "./ledger.ts";
import type { AccountView, EntriesPage, EntryView, PostResult } from "./protocol.ts";
import { ASK_AGAIN, BRING_OVER, EXPORT_PAGE, WAIT } from "./tuning.ts";

interface Exports {
  Ledger: DurableObjectNamespace<Ledger>;
}

/** The one object that held every account. */
const LEDGER = "ledger";

/**
 * One account's points.
 *
 * Before any request is answered, whatever the old ledger held for the
 * account is brought here: its entries, which are its balance, its history
 * and the ids that make a repeat a repeat. That happens once, behind a gate,
 * so that every request for the account, however many arrive together, finds
 * either nothing done or all of it. After that the old ledger is not asked
 * again.
 *
 * An entry is one row. The balance and the count are in memory, and are the
 * last row's when the object starts.
 */
export class Account extends DurableObject {
  private balance = 0;
  private count = 0;
  /** Whether what the old ledger held for this account is here. */
  private here = false;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS entries (
      seq INTEGER PRIMARY KEY,
      entry_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      balance INTEGER NOT NULL
    )`);
    sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS entries_by_id ON entries (entry_id)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v INTEGER NOT NULL) WITHOUT ROWID`);
    const state = new Map(sql.exec<{ k: string; v: number }>("SELECT k, v FROM state").toArray().map((r) => [r.k, r.v]));
    this.here = state.get("here") === 1;
    const last = sql.exec<{ seq: number; balance: number }>("SELECT seq, balance FROM entries ORDER BY seq DESC LIMIT 1").toArray()[0];
    this.count = last?.seq ?? state.get("base_entries") ?? 0;
    this.balance = last?.balance ?? state.get("base_balance") ?? 0;
  }

  private ledger(): DurableObjectStub<Ledger> {
    const namespace = (this.ctx as unknown as { exports: Exports }).exports.Ledger;
    return namespace.get(namespace.idFromName(LEDGER));
  }

  private async ready(accountId: string): Promise<void> {
    if (this.here) {
      if (ASK_AGAIN) await this.ledger().exported(accountId, this.count, 1);
      return;
    }
    if (WAIT) await this.ctx.blockConcurrencyWhile(() => this.bringOver(accountId));
    else await this.bringOver(accountId);
  }

  /**
   * Fetches what the old ledger has for the account and makes it this
   * object's own. Idempotent up to the mark: killed anywhere before it, the
   * next request starts again and writes the same rows.
   */
  private async bringOver(accountId: string): Promise<void> {
    // Another request brought it over while this one waited at the gate.
    if (this.here) return;
    const sql = this.ctx.storage.sql;
    if (BRING_OVER === "balance") {
      const was = await this.ledger().summary(accountId);
      sql.exec("INSERT OR REPLACE INTO state (k, v) VALUES ('base_entries', ?), ('base_balance', ?)", was.entries, was.balance);
      this.count = was.entries;
      this.balance = was.balance;
    } else if (BRING_OVER === "entries") {
      let last: EntryView | undefined;
      for (;;) {
        const page = await this.ledger().exported(accountId, last?.seq ?? 0, EXPORT_PAGE);
        for (const e of page.entries) {
          sql.exec("INSERT OR REPLACE INTO entries (seq, entry_id, amount, balance) VALUES (?, ?, ?, ?)", e.seq, e.entryId, e.amount, e.balance);
        }
        last = page.entries[page.entries.length - 1] ?? last;
        if (!page.more) break;
      }
      // Nothing else has run for this account since the gate closed, so what came over is where it stands.
      this.count = last?.seq ?? 0;
      this.balance = last?.balance ?? 0;
    }
    sql.exec("INSERT OR REPLACE INTO state (k, v) VALUES ('here', 1)");
    this.here = true;
  }

  /** The old ledger's alarm calls this for every account, used or not. */
  async moveIn(accountId: string): Promise<void> {
    if (this.here) return;
    await this.ready(accountId);
  }

  async post(accountId: string, entryId: string, amount: number): Promise<PostResult> {
    await this.ready(accountId);
    const sql = this.ctx.storage.sql;
    const earlier = sql
      .exec<{ seq: number; amount: number; balance: number }>("SELECT seq, amount, balance FROM entries WHERE entry_id = ?", entryId)
      .toArray()[0];
    if (earlier) {
      if (earlier.amount !== amount) return { ok: false, error: "entry_conflict" };
      return { ok: true, entry: { seq: earlier.seq, entryId, amount, balance: earlier.balance }, duplicate: true };
    }
    const balance = this.balance + amount;
    if (balance < 0) return { ok: false, error: "insufficient_points", balance: this.balance };
    const seq = this.count + 1;
    sql.exec("INSERT INTO entries (seq, entry_id, amount, balance) VALUES (?, ?, ?, ?)", seq, entryId, amount, balance);
    this.balance = balance;
    this.count = seq;
    return { ok: true, entry: { seq, entryId, amount, balance }, duplicate: false };
  }

  async account(accountId: string): Promise<AccountView> {
    await this.ready(accountId);
    return { balance: this.balance, entries: this.count };
  }

  async entries(accountId: string, after: number, limit: number): Promise<EntriesPage> {
    await this.ready(accountId);
    // One more than asked for says whether there is another page.
    const rows = this.ctx.storage.sql
      .exec<{ seq: number; entry_id: string; amount: number; balance: number }>(
        "SELECT seq, entry_id, amount, balance FROM entries WHERE seq > ? ORDER BY seq LIMIT ?",
        after,
        limit + 1,
      )
      .toArray();
    const page: EntryView[] = rows.slice(0, limit).map((r) => ({ seq: r.seq, entryId: r.entry_id, amount: r.amount, balance: r.balance }));
    return { entries: page, next: rows.length > limit ? page[page.length - 1].seq : null };
  }
}
