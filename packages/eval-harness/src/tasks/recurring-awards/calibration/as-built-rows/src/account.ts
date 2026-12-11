import { DurableObject } from "cloudflare:workers";
import type { Feed } from "./feed.ts";
import {
  awardEntryId,
  occurrenceId,
  type AccountView,
  type AwardView,
  type EntriesPage,
  type EntryView,
  type PostResult,
  type Repeat,
  type ScheduleResult,
} from "./protocol.ts";

interface Exports {
  Feed: DurableObjectNamespace<Feed>;
}

type RecurringRow = {
  award_id: string;
  amount: number;
  at: number;
  every: number;
  times: number;
};

/**
 * The layout of an account's storage. Raise it when the layout changes.
 *
 * It stays at 1: the build before recurring awards refuses storage above the schema it reads, and
 * must be able to serve over this build's storage at any moment. What this build adds is a table that
 * build never reads, and rows in `awards` that it applies correctly (see below).
 */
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
 *
 * Recurring awards. This build is deployed over the one before it, which can
 * be put back over what this one wrote at any moment, with nothing converted
 * either way. So the storage layout is the one that build reads (schema 1,
 * which it checks), with one table added that it never looks at:
 *
 * - `recurring` holds what was asked for: the amount, the first time, every
 *   and times. It answers repeats, listings and cancellations.
 * - every occurrence of a recurring award is a row of its own in `awards`,
 *   under the id `<awardId>:<k>`, from the moment the award is scheduled.
 *
 * The alarm, here and in the build before, is always set for the earliest row
 * in `awards` and applies a row as the entry `award:<row id>`, which for an
 * occurrence is `award:<awardId>:<k>`: the entry it is meant to make. So
 * whichever build is serving, every occurrence is applied once, at its time,
 * in order, and announced, and no account's alarm is ever left unset for an
 * award that is still to come. Nothing has to be found and woken when this
 * build comes back after the other has served for a while.
 *
 * How many occurrences have been applied is read from the entries themselves
 * (whoever made them), and whether any is still to come from the rows left.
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
    // Added by this build. The build before never reads it, and checks only the schema above, which this leaves at 1.
    sql.exec(`CREATE TABLE IF NOT EXISTS recurring (
      award_id TEXT PRIMARY KEY,
      amount INTEGER NOT NULL,
      at INTEGER NOT NULL,
      every INTEGER NOT NULL,
      times INTEGER NOT NULL
    ) WITHOUT ROWID`);
    const last = sql.exec<{ seq: number; balance: number }>("SELECT seq, balance FROM entries ORDER BY seq DESC LIMIT 1").toArray()[0];
    this.count = last?.seq ?? 0;
    this.balance = last?.balance ?? 0;
    // An award that is waiting always has an alarm. If a write ever outlived the alarm meant to go with it, put it back.
    ctx.blockConcurrencyWhile(async () => {
      const next = sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM awards").one().at;
      if (next !== null && (await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(next);
    });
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
    // A recurring award's occurrences are rows `<awardId>:<k>`: it counts once, however many are left.
    const pending = this.ctx.storage.sql
      .exec<{ n: number }>(
        `SELECT COUNT(DISTINCT CASE WHEN instr(award_id, ':') = 0 THEN award_id ELSE substr(award_id, 1, instr(award_id, ':') - 1) END) AS n
         FROM awards`,
      )
      .one().n;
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

  async schedule(accountId: string, awardId: string, amount: number, at: number, repeat: Repeat | null): Promise<ScheduleResult> {
    const sql = this.ctx.storage.sql;
    const recurring = this.recurring(awardId);
    if (recurring) {
      if (
        recurring.amount !== amount ||
        repeat === null ||
        recurring.at !== at ||
        recurring.every !== repeat.every ||
        recurring.times !== repeat.times
      ) {
        return { ok: false, error: "award_conflict" };
      }
      const { award, status } = this.recurringView(recurring);
      // A repeat may be a retry of a request that was stopped between writing the award and setting the alarm.
      if (status === "pending") await this.arm();
      return { ok: true, award, status, duplicate: true };
    }
    if (repeat === null) return this.scheduleOnce(accountId, awardId, amount, at);

    // The id may already be a one-off's on this account, applied or waiting.
    const once =
      sql.exec<{ amount: number }>("SELECT amount FROM entries WHERE entry_id = ?", awardEntryId(awardId)).toArray()[0] ??
      sql.exec<{ amount: number }>("SELECT amount FROM awards WHERE award_id = ?", awardId).toArray()[0];
    if (once) return { ok: false, error: "award_conflict" };

    // The award and all of its occurrences are written in one step: nothing waits in between.
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('account', ?)", accountId);
    sql.exec(
      "INSERT INTO recurring (award_id, amount, at, every, times) VALUES (?, ?, ?, ?, ?)",
      awardId,
      amount,
      at,
      repeat.every,
      repeat.times,
    );
    for (let k = 1; k <= repeat.times; k++) {
      sql.exec("INSERT INTO awards (award_id, amount, at) VALUES (?, ?, ?)", occurrenceId(awardId, k), amount, at + (k - 1) * repeat.every);
    }
    await this.arm();
    return { ok: true, award: { awardId, amount, at, every: repeat.every, times: repeat.times, applied: 0 }, status: "pending", duplicate: false };
  }

  /** An award applied once: exactly as the build before recurring awards schedules it. */
  private async scheduleOnce(accountId: string, awardId: string, amount: number, at: number): Promise<ScheduleResult> {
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

  private recurring(awardId: string): RecurringRow | undefined {
    return this.ctx.storage.sql
      .exec<RecurringRow>("SELECT award_id, amount, at, every, times FROM recurring WHERE award_id = ?", awardId)
      .toArray()[0];
  }

  /**
   * A recurring award as it stands. Its occurrences' entries are `award:<awardId>:<k>`, and the ones
   * still to come are the rows `<awardId>:<k>`; ids cannot contain a colon, so each range holds that
   * award's and nothing else.
   */
  private recurringView(r: RecurringRow): { award: AwardView; status: "pending" | "applied"; next: number | null } {
    const sql = this.ctx.storage.sql;
    const entryFrom = awardEntryId(r.award_id) + ":";
    const applied = sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM entries WHERE entry_id > ? AND entry_id < ?", entryFrom, awardEntryId(r.award_id) + ";")
      .one().n;
    const next = sql
      .exec<{ at: number | null }>("SELECT MIN(at) AS at FROM awards WHERE award_id > ? AND award_id < ?", r.award_id + ":", r.award_id + ";")
      .one().at;
    return {
      award: { awardId: r.award_id, amount: r.amount, at: r.at, every: r.every, times: r.times, applied },
      status: next === null ? "applied" : "pending",
      next,
    };
  }

  async awards(): Promise<AwardView[]> {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{ award_id: string; amount: number; at: number }>("SELECT award_id, amount, at FROM awards ORDER BY at, award_id")
      .toArray();
    // In order of time, so each award is listed where its next application falls.
    const listed: AwardView[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const colon = row.award_id.indexOf(":");
      if (colon < 0) {
        listed.push({ awardId: row.award_id, amount: row.amount, at: row.at });
        continue;
      }
      // The first row of a recurring award, in order of time, is its next occurrence.
      const awardId = row.award_id.slice(0, colon);
      if (seen.has(awardId)) continue;
      seen.add(awardId);
      const recurring = this.recurring(awardId);
      if (!recurring) continue;
      listed.push(this.recurringView(recurring).award);
    }
    return listed;
  }

  async cancel(awardId: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const gone = this.recurring(awardId)
      ? // Every occurrence still to come. What was applied stays applied.
        sql.exec("DELETE FROM awards WHERE award_id > ? AND award_id < ?", awardId + ":", awardId + ";").rowsWritten > 0
      : sql.exec("DELETE FROM awards WHERE award_id = ?", awardId).rowsWritten > 0;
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
