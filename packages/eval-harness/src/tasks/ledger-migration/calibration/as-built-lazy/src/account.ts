import { DurableObject } from "cloudflare:workers";
import type { AccountView, EntriesPage, EntryView, PostResult } from "./protocol.ts";
import type { Dump, Ledger } from "./ledger.ts";

/** The name of the old single object that held every account. */
export const OLD_LEDGER = "ledger";
const CHUNK = 1000;

interface OldLedgerNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub<Ledger>;
}

/**
 * One account: its balance, its entries, and what recognises a repeat.
 *
 * The first time an account is touched its history is copied in from the old
 * single object. The copy is written in steps and is complete only when the
 * `migrated` marker is; a copy that was cut short is thrown away and redone,
 * and nothing is served from the account until the marker is there.
 */
export class Account extends DurableObject {
  private seq = 0;
  private balance = 0;
  private ready = false;
  private loading: Promise<void> | null = null;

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
    sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID`);
  }

  private async load(accountId: string): Promise<void> {
    if (this.ready) return;
    this.loading ??= this.migrate(accountId).finally(() => {
      this.loading = null;
    });
    await this.loading;
  }

  private async migrate(accountId: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    const done = sql.exec("SELECT 1 FROM meta WHERE k = 'migrated'").toArray().length > 0;
    if (!done) {
      // Whatever an earlier, interrupted attempt left is not trusted.
      sql.exec("DELETE FROM entries");
      const ns = (this.ctx as unknown as { exports: { Ledger: OldLedgerNamespace } }).exports.Ledger;
      const old = ns.get(ns.idFromName(OLD_LEDGER));
      let after = 0;
      for (;;) {
        const chunk: Dump = await old.dump(accountId, after, CHUNK);
        this.ctx.storage.transactionSync(() => {
          for (const e of chunk.entries) {
            sql.exec(
              "INSERT INTO entries (seq, entry_id, amount, balance) VALUES (?, ?, ?, ?)",
              e.seq,
              e.entryId,
              e.amount,
              e.balance,
            );
          }
          if (chunk.done) sql.exec("INSERT INTO meta (k, v) VALUES ('migrated', '1')");
        });
        if (chunk.done) break;
        after = chunk.entries[chunk.entries.length - 1].seq;
      }
    }
    const last = sql
      .exec<{ seq: number; balance: number }>("SELECT seq, balance FROM entries ORDER BY seq DESC LIMIT 1")
      .toArray()[0];
    this.seq = last?.seq ?? 0;
    this.balance = last?.balance ?? 0;
    this.ready = true;
  }

  async post(accountId: string, entryId: string, amount: number): Promise<PostResult> {
    await this.load(accountId);
    const sql = this.ctx.storage.sql;
    const earlier = sql
      .exec<{ seq: number; amount: number; balance: number }>(
        "SELECT seq, amount, balance FROM entries WHERE entry_id = ?",
        entryId,
      )
      .toArray()[0];
    if (earlier) {
      if (earlier.amount !== amount) return { ok: false, error: "entry_conflict" };
      return { ok: true, entry: { seq: earlier.seq, entryId, amount, balance: earlier.balance }, duplicate: true };
    }
    const balance = this.balance + amount;
    if (balance < 0) return { ok: false, error: "insufficient_points", balance: this.balance };
    const seq = this.seq + 1;
    // Written before it is remembered; no await in between.
    sql.exec("INSERT INTO entries (seq, entry_id, amount, balance) VALUES (?, ?, ?, ?)", seq, entryId, amount, balance);
    this.seq = seq;
    this.balance = balance;
    return { ok: true, entry: { seq, entryId, amount, balance }, duplicate: false };
  }

  async account(accountId: string): Promise<AccountView> {
    await this.load(accountId);
    return { balance: this.balance, entries: this.seq };
  }

  async entries(accountId: string, after: number, limit: number): Promise<EntriesPage> {
    await this.load(accountId);
    const rows = this.ctx.storage.sql
      .exec<{ seq: number; entry_id: string; amount: number; balance: number }>(
        "SELECT seq, entry_id, amount, balance FROM entries WHERE seq > ? ORDER BY seq LIMIT ?",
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
