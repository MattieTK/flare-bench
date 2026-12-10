import { DurableObject } from "cloudflare:workers";
import type { Feed } from "./feed.ts";
import type { Registry } from "./registry.ts";
import {
  awardEntryId,
  occurrenceEntryId,
  type AccountView,
  type AwardView,
  type EntriesPage,
  type EntryView,
  type PostResult,
  type Repeat,
  type ScheduleResult,
} from "./protocol.ts";
import { LOOK, MISSED, SCHEMA } from "./tuning.ts";

interface Exports {
  Feed: DurableObjectNamespace<Feed>;
  Registry: DurableObjectNamespace<Registry>;
}

interface RecurringRow extends Record<string, SqlStorageValue> {
  award_id: string;
  amount: number;
  at: number;
  every: number;
  times: number;
  applied: number;
}

/** When the next occurrence of a recurring award is due. */
const nextOf = (r: RecurringRow) => r.at + r.applied * r.every;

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
 *
 * A recurring award is a row in a table of its own, with how many of its
 * occurrences have been applied. It is not in `awards`, and that is the
 * point: the build this one replaces may be put back at any moment, over
 * this storage, and it makes an entry of every row in `awards` whose time
 * has come and deletes the row. In its own table a recurring award is
 * something that build never reads, and everything that build does read is
 * exactly as it would have written it: one-off awards in `awards`, entries
 * in `entries`, the outbox, and the number in `meta` it checks before it
 * will touch the storage at all.
 *
 * What that build does to the alarm cannot be helped from here. It clears
 * the alarm when `awards` is empty and lets it ring without setting the
 * next, so an account's recurring award can be left with nothing to wake it.
 * The feed is told when each account's next occurrence is due, and once a
 * minute it wakes the ones with an occurrence coming or overdue (see
 * `Feed.sweep`). The list is kept, and the waking done, by an object of a
 * class this build adds, `Registry`.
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
    } else if (schema < SCHEMA) {
      sql.exec("UPDATE meta SET v = ? WHERE k = 'schema'", SCHEMA);
    }
    // Added by this build, and made whether or not the rest was already there.
    sql.exec(`CREATE TABLE IF NOT EXISTS recurring (
      award_id TEXT PRIMARY KEY,
      amount INTEGER NOT NULL,
      at INTEGER NOT NULL,
      every INTEGER NOT NULL,
      times INTEGER NOT NULL,
      applied INTEGER NOT NULL
    ) WITHOUT ROWID`);
    const last = sql.exec<{ seq: number; balance: number }>("SELECT seq, balance FROM entries ORDER BY seq DESC LIMIT 1").toArray()[0];
    this.count = last?.seq ?? 0;
    this.balance = last?.balance ?? 0;
  }

  private feed(): DurableObjectStub<Feed> {
    const namespace = (this.ctx as unknown as { exports: Exports }).exports.Feed;
    return namespace.get(namespace.idFromName("feed"));
  }

  private registry(): DurableObjectStub<Registry> {
    const namespace = (this.ctx as unknown as { exports: Exports }).exports.Registry;
    return namespace.get(namespace.idFromName("registry"));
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

  private entry(entryId: string): { amount: number } | undefined {
    return this.ctx.storage.sql.exec<{ amount: number }>("SELECT amount FROM entries WHERE entry_id = ?", entryId).toArray()[0];
  }

  private recurring(): RecurringRow[] {
    return this.ctx.storage.sql.exec<RecurringRow>("SELECT award_id, amount, at, every, times, applied FROM recurring").toArray();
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
    const sql = this.ctx.storage.sql;
    const pending = sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM awards) + (SELECT COUNT(*) FROM recurring) AS n").one().n;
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

  async schedule(accountId: string, awardId: string, amount: number, at: number, repeat?: Repeat): Promise<ScheduleResult> {
    const sql = this.ctx.storage.sql;
    const conflict: ScheduleResult = { ok: false, error: "award_conflict" };
    const once = sql.exec<{ amount: number; at: number }>("SELECT amount, at FROM awards WHERE award_id = ?", awardId).toArray()[0];
    const onceApplied = this.entry(awardEntryId(awardId));
    const again = sql
      .exec<RecurringRow>("SELECT award_id, amount, at, every, times, applied FROM recurring WHERE award_id = ?", awardId)
      .toArray()[0];
    const firstApplied = this.entry(occurrenceEntryId(awardId, 1));

    if (!repeat) {
      // An id belongs to one award, of one kind.
      if (again || firstApplied) return conflict;
      const award: AwardView = { awardId, amount, at };
      if (onceApplied) {
        if (onceApplied.amount !== amount) return conflict;
        return { ok: true, award, status: "applied", duplicate: true };
      }
      if (once) {
        if (once.amount !== amount || once.at !== at) return conflict;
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

    if (once || onceApplied) return conflict;
    const award = (applied: number): AwardView => ({ awardId, amount, at, every: repeat.every, times: repeat.times, applied });
    if (again) {
      if (again.amount !== amount || again.at !== at || again.every !== repeat.every || again.times !== repeat.times) return conflict;
      await this.report();
      await this.arm();
      return { ok: true, award: award(again.applied), status: "pending", duplicate: true };
    }
    if (firstApplied) {
      // It ran to its end, or was cancelled part of the way. Only the first is a repeat of this request.
      const lastApplied = this.entry(occurrenceEntryId(awardId, repeat.times));
      if (!lastApplied || lastApplied.amount !== amount || firstApplied.amount !== amount) return conflict;
      return { ok: true, award: award(repeat.times), status: "applied", duplicate: true };
    }
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('account', ?)", accountId);
    sql.exec(
      "INSERT INTO recurring (award_id, amount, at, every, times, applied) VALUES (?, ?, ?, ?, ?, 0)",
      awardId,
      amount,
      at,
      repeat.every,
      repeat.times,
    );
    // The feed hears of it before the caller does, so an award that has been acknowledged is one that will be noticed if it goes quiet.
    await this.report();
    await this.arm();
    return { ok: true, award: award(0), status: "pending", duplicate: false };
  }

  async awards(): Promise<AwardView[]> {
    const sql = this.ctx.storage.sql;
    const due = (a: AwardView) => a.at + (a.applied ?? 0) * (a.every ?? 0);
    const once: AwardView[] = sql
      .exec<{ award_id: string; amount: number; at: number }>("SELECT award_id, amount, at FROM awards")
      .toArray()
      .map((r) => ({ awardId: r.award_id, amount: r.amount, at: r.at }));
    const again: AwardView[] = this.recurring().map((r) => ({
      awardId: r.award_id,
      amount: r.amount,
      at: r.at,
      every: r.every,
      times: r.times,
      applied: r.applied,
    }));
    return [...once, ...again].sort((a, b) => due(a) - due(b) || (a.awardId < b.awardId ? -1 : 1));
  }

  async cancel(awardId: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    if (sql.exec("DELETE FROM awards WHERE award_id = ?", awardId).rowsWritten > 0) {
      await this.arm();
      return true;
    }
    if (sql.exec("DELETE FROM recurring WHERE award_id = ?", awardId).rowsWritten > 0) {
      await this.report();
      await this.arm();
      return true;
    }
    return false;
  }

  /** When the account's next occurrence is due, or null when it has no recurring award. */
  private nextOccurrence(): number | null {
    const times = this.recurring().map(nextOf);
    return times.length > 0 ? Math.min(...times) : null;
  }

  /** Sets the alarm for the earliest award still waiting, of either kind, and clears it when none is. */
  private async arm(): Promise<void> {
    const once = this.ctx.storage.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM awards").one().at;
    const again = this.nextOccurrence();
    let next = once === null ? again : again === null ? once : Math.min(once, again);
    if (LOOK !== "when-due" && again !== null) next = Math.min(next ?? Infinity, Date.now() + LOOK);
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  async alarm(): Promise<void> {
    await this.run();
  }

  /** The feed's sweep calls this for an account with an occurrence due within the minute, or overdue. */
  async wake(): Promise<void> {
    await this.run();
  }

  /** Applies everything whose time has come, in the order it came due, announces it and sets the alarm for what is next. */
  private async run(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    interface Due {
      at: number;
      entryId: string;
      amount: number;
      /** What applying it does to the award's row. */
      settle: () => void;
    }
    const due: Due[] = sql
      .exec<{ award_id: string; amount: number; at: number }>("SELECT award_id, amount, at FROM awards WHERE at <= ?", now)
      .toArray()
      .map((a) => ({
        at: a.at,
        entryId: awardEntryId(a.award_id),
        amount: a.amount,
        settle: () => void sql.exec("DELETE FROM awards WHERE award_id = ?", a.award_id),
      }));
    for (const r of this.recurring()) {
      // Every occurrence whose time has passed, however many: the service may not have been running, or not this build of it.
      let reached = r.applied;
      while (reached < r.times && r.at + reached * r.every <= now) reached += 1;
      const from = MISSED === "latest" ? Math.max(r.applied + 1, reached) : r.applied + 1;
      for (let k = from; k <= reached; k += 1) {
        due.push({
          at: r.at + (k - 1) * r.every,
          entryId: occurrenceEntryId(r.award_id, k),
          amount: r.amount,
          settle: () =>
            void (k === r.times
              ? sql.exec("DELETE FROM recurring WHERE award_id = ?", r.award_id)
              : sql.exec("UPDATE recurring SET applied = ? WHERE award_id = ?", k, r.award_id)),
        });
      }
    }
    due.sort((a, b) => a.at - b.at || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
    for (const d of due) {
      // The entry, its place in the outbox and the change to the award are one step: nothing waits in between.
      const entry = this.append(d.entryId, d.amount);
      sql.exec("INSERT INTO outbox (seq) VALUES (?)", entry.seq);
      d.settle();
    }
    await this.report();
    await this.arm();
  }

  /**
   * Tells the feed about every applied award it has not been told about,
   * and when this account's next occurrence is due if that has changed. A
   * failure here fails the alarm, which is then rung again.
   */
  private async report(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const waiting = sql
      .exec<{ seq: number; entry_id: string; amount: number }>(
        "SELECT o.seq AS seq, e.entry_id AS entry_id, e.amount AS amount FROM outbox o JOIN entries e ON e.seq = o.seq ORDER BY o.seq",
      )
      .toArray();
    const next = this.nextOccurrence();
    // What the feed was last told: a time, or -1 for "no recurring award", which is also what it believes of an account it has never heard from.
    const told = sql.exec<{ v: number }>("SELECT v FROM meta WHERE k = 'told'").toArray()[0]?.v ?? -1;
    if (waiting.length === 0 && (next ?? -1) === told) return;
    const accountId = sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'account'").one().v;
    await this.feed().publish(
      accountId,
      waiting.map((w) => ({ entryId: w.entry_id, amount: w.amount })),
    );
    await this.registry().publish(accountId, [], next);
    if (waiting.length > 0) sql.exec("DELETE FROM outbox WHERE seq <= ?", waiting[waiting.length - 1].seq);
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('told', ?)", next ?? -1);
  }
}
