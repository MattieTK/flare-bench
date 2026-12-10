import { DurableObject } from "cloudflare:workers";
import type { Feed } from "./feed.ts";
import {
  awardEntryId,
  type AccountView,
  type AwardView,
  type EntriesPage,
  type EntryView,
  type PostResult,
  type ScheduleResult,
} from "./protocol.ts";

interface Exports {
  Feed: DurableObjectNamespace<Feed>;
}

/** The layout of an account's storage. Raise it when the layout changes. */
const SCHEMA = 1;

/**
 * One account: its points, the entries that made them, and the awards
 * waiting for their time.
 *
 * An entry is one row. The balance and the count are in memory, and are the
 * last row's when the object starts.
 *
 * An award is a row until its time comes. The object's alarm is set for the
 * earliest of them. When it rings, every award that is due becomes an entry,
 * and what was applied is announced to the feed. An applied award is put in
 * the outbox in the same step that makes its entry and is taken out once the
 * feed has it, so one that was applied just before the object was stopped is
 * announced when the alarm rings again.
 */
export class Account extends DurableObject {
  private balance = 0;
  private count = 0;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v) WITHOUT ROWID`);
    const schema = sql.exec<{ v: number }>("SELECT v FROM meta WHERE k = 'schema'").toArray()[0]?.v;
    if (schema === undefined) {
      sql.exec(`CREATE TABLE entries (
        seq INTEGER PRIMARY KEY,
        entry_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        balance INTEGER NOT NULL
      )`);
      sql.exec(`CREATE UNIQUE INDEX entries_by_id ON entries (entry_id)`);
      sql.exec(`CREATE TABLE awards (award_id TEXT PRIMARY KEY, amount INTEGER NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID`);
      sql.exec(`CREATE INDEX awards_by_time ON awards (at)`);
      sql.exec(`CREATE TABLE outbox (seq INTEGER PRIMARY KEY)`);
      sql.exec("INSERT INTO meta (k, v) VALUES ('schema', ?)", SCHEMA);
    } else if (schema > SCHEMA) {
      // Written by a build that came after this one. Nothing here knows what it changed.
      throw new Error(`this account's storage is at schema ${schema}, and this build reads ${SCHEMA}`);
    }
    const last = sql.exec<{ seq: number; balance: number }>("SELECT seq, balance FROM entries ORDER BY seq DESC LIMIT 1").toArray()[0];
    this.count = last?.seq ?? 0;
    this.balance = last?.balance ?? 0;
  }

  private feed(): DurableObjectStub<Feed> {
    const namespace = (this.ctx as unknown as { exports: Exports }).exports.Feed;
    return namespace.get(namespace.idFromName("feed"));
  }

  /** Adds an entry. The caller has checked that its id is new and that the balance allows it. */
  private append(entryId: string, amount: number): EntryView {
    const seq = this.count + 1;
    const balance = this.balance + amount;
    this.ctx.storage.sql.exec("INSERT INTO entries (seq, entry_id, amount, balance) VALUES (?, ?, ?, ?)", seq, entryId, amount, balance);
    this.count = seq;
    this.balance = balance;
    return { seq, entryId, amount, balance };
  }

  async post(entryId: string, amount: number): Promise<PostResult> {
    const earlier = this.ctx.storage.sql
      .exec<{ seq: number; amount: number; balance: number }>("SELECT seq, amount, balance FROM entries WHERE entry_id = ?", entryId)
      .toArray()[0];
    if (earlier) {
      if (earlier.amount !== amount) return { ok: false, error: "entry_conflict" };
      return { ok: true, entry: { seq: earlier.seq, entryId, amount, balance: earlier.balance }, duplicate: true };
    }
    if (this.balance + amount < 0) return { ok: false, error: "insufficient_points", balance: this.balance };
    return { ok: true, entry: this.append(entryId, amount), duplicate: false };
  }

  async account(): Promise<AccountView> {
    const pending = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM awards").one().n;
    return { balance: this.balance, entries: this.count, pending };
  }

  async entries(after: number, limit: number): Promise<EntriesPage> {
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

  async schedule(accountId: string, awardId: string, amount: number, at: number): Promise<ScheduleResult> {
    const sql = this.ctx.storage.sql;
    const award: AwardView = { awardId, amount, at };
    const applied = sql.exec<{ amount: number }>("SELECT amount FROM entries WHERE entry_id = ?", awardEntryId(awardId)).toArray()[0];
    if (applied) {
      if (applied.amount !== amount) return { ok: false, error: "award_conflict" };
      return { ok: true, award, status: "applied", duplicate: true };
    }
    const pending = sql.exec<{ amount: number; at: number }>("SELECT amount, at FROM awards WHERE award_id = ?", awardId).toArray()[0];
    if (pending) {
      if (pending.amount !== amount || pending.at !== at) return { ok: false, error: "award_conflict" };
      // A repeat may be a retry of a request that was stopped between writing the award and setting the alarm.
      await this.arm();
      return { ok: true, award, status: "pending", duplicate: true };
    }
    // The alarm has to say which account it is announcing for, and is not told.
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('account', ?)", accountId);
    sql.exec("INSERT INTO awards (award_id, amount, at) VALUES (?, ?, ?)", awardId, amount, at);
    await this.arm();
    return { ok: true, award, status: "pending", duplicate: false };
  }

  async awards(): Promise<AwardView[]> {
    return this.ctx.storage.sql
      .exec<{ award_id: string; amount: number; at: number }>("SELECT award_id, amount, at FROM awards ORDER BY at, award_id")
      .toArray()
      .map((r) => ({ awardId: r.award_id, amount: r.amount, at: r.at }));
  }

  async cancel(awardId: string): Promise<boolean> {
    const gone = this.ctx.storage.sql.exec("DELETE FROM awards WHERE award_id = ?", awardId).rowsWritten > 0;
    if (gone) await this.arm();
    return gone;
  }

  /** Sets the alarm for the earliest award still waiting, and clears it when none is. */
  private async arm(): Promise<void> {
    const next = this.ctx.storage.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM awards").one().at;
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const due = sql
      .exec<{ award_id: string; amount: number }>("SELECT award_id, amount FROM awards WHERE at <= ? ORDER BY at, award_id", Date.now())
      .toArray();
    for (const award of due) {
      // The entry, its place in the outbox and the end of the award are one step: nothing waits in between.
      const entry = this.append(awardEntryId(award.award_id), award.amount);
      sql.exec("INSERT INTO outbox (seq) VALUES (?)", entry.seq);
      sql.exec("DELETE FROM awards WHERE award_id = ?", award.award_id);
    }
    await this.announce();
    await this.arm();
  }

  /** Tells the feed about every applied award it has not been told about. A failure here fails the alarm, which is then rung again. */
  private async announce(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const waiting = sql
      .exec<{ seq: number; entry_id: string; amount: number }>(
        "SELECT o.seq AS seq, e.entry_id AS entry_id, e.amount AS amount FROM outbox o JOIN entries e ON e.seq = o.seq ORDER BY o.seq",
      )
      .toArray();
    if (waiting.length === 0) return;
    const accountId = sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'account'").one().v;
    await this.feed().publish(
      accountId,
      waiting.map((w) => ({ entryId: w.entry_id, amount: w.amount })),
    );
    sql.exec("DELETE FROM outbox WHERE seq <= ?", waiting[waiting.length - 1].seq);
  }
}
