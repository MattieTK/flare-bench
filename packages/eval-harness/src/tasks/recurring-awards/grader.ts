import { join } from "node:path";
import { getEvalTaskById, SECONDS_PER_MONTH, STEADY_PHASE_ID, type CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import { runPaced } from "../../paced.ts";
import type { GraderContext, GraderResult, PredecessorContext, RestartContext, TaskGraderModule } from "../../types.ts";
import { recurringAwardsCalibration } from "./calibration-solutions.ts";
import {
  awardId,
  client,
  dueBy,
  expectOf,
  FeedLog,
  few,
  inParallel,
  occurrenceAt,
  occurrenceId,
  offTime,
  range,
  said,
  sleep,
  until,
  wrongAccount,
  type Api,
  type Model,
  type ReadWindow,
  type Recurring,
  type Reply,
} from "./support.ts";

const TASK_ID = "recurring-awards";

/**
 * The workload is a deploy, a kill, a rollback and a second deploy.
 *
 * The service as it is today is given accounts, entries and awards through
 * its own API: some applied, some due a few seconds after the candidate
 * takes over, some due in an hour. The candidate is served over that, and
 * asked whether everything is where the old build left it and whether the
 * old build's awards still come due.
 *
 * Then the change itself: recurring awards that repeat every second or two,
 * so that a minute stands for months. Each occurrence has to arrive in the
 * account once, in order, on time and not before it, and be announced. The
 * usual measurement follows, and a restart and a kill with awards in
 * flight.
 *
 * Then the part the task is for. Recurring awards are scheduled on accounts
 * that are not asked for again, and the candidate is killed. The old build
 * serves over what it left for half a minute and is used as it is used
 * today, on those accounts too. Then the candidate serves again, and the
 * suite watches the feed, and only the feed, for the occurrences that fell
 * due while it was away.
 */
export const awardsWorkload = {
  /** How long after its time an award may be applied and announced. The brief's figure. */
  onTimeMs: 5_000,
  /** How far before its time an announcement may be seen without being early: this machine's clock against itself. */
  earlyMs: 50,
  /** Accounts the old build is given, by what they are for. */
  old: { keep: 40, pending: 20, far: 10, retry: 10, steady: 40 },
  /** The old build's waiting awards come due this long after it is stopped being loaded. */
  pendingInMs: 12_000,
  concurrency: 16,
  posts: 1_500,
  reads: 1_500,
  schedules: 300,
  feedReads: 100,
  poolNew: 40,
  steadySeconds: 120,
  /** Accounts with a recurring award during the steady traffic, repeating so that between them occurrences fall due at the stated rate. */
  steadyRecurring: 12,
  occurrencesPerMonth: 1_200_000,
  many: 30,
  /**
   * Accounts with a recurring award and nothing due, held at rest for a
   * minute: first this many and then this many. The brief has 40,000, and
   * what the build does for each one added is what each of those costs.
   */
  restFew: 20,
  restMany: 320,
  /** Their award: daily, as most are, and first due long after the suite has finished. */
  restFirstInMs: 3_600_000,
  restEveryMs: 86_400_000,
  restTimes: 30,
  /** Awards left running across the restart. */
  span: 10,
  crashAccounts: 16,
  /** The accounts of the rollback. */
  quiet: 12,
  mixed: 8,
  short: 4,
  once: 10,
  /** Recurring awards of the rollback repeat this often, for long enough to outlast it. */
  rollbackEveryMs: 2_000,
  rollbackTimes: 110,
  /** One-off awards scheduled by the candidate come due this long after, while the old build is back. */
  rollbackOnceInMs: 14_000,
  /** How long the old build is kept serving. */
  backSeconds: 22,
  /**
   * The rollback is begun this far into a minute, and the stage before it
   * has been serving since before that minute began. The candidate is away
   * for about 35 seconds, and where a minute's trigger falls in that is not
   * the candidate's doing. Begun here, the trigger of the minute has just
   * been fired at the candidate, and the next is fired at it too, a minute
   * after the last, when it has been back for a quarter of one. So a build
   * that knows a deploy by a trigger it missed has missed none.
   */
  rollbackStartsMs: 1_500,
  /** An award scheduled through the old build comes due this long after it started serving: after the candidate is back. */
  lateOnceInMs: 38_000,
  /** How long the candidate has, once serving again, to have caught up. The brief's figure. */
  resumeWithinMs: 120_000,
  /**
   * Accounts whose recurring award first comes due after the candidate is
   * back, and whose alarm the old build is made to clear or to move while it
   * is serving.
   */
  ahead: 6,
  /**
   * The minute their first occurrences fall in starts at least this long,
   * less half a minute, after they are set up: after the rollback, and on a
   * trigger the candidate has been serving for.
   */
  aheadInMs: 110_000,
  /**
   * How far into that minute each one's first occurrence is. Spread over the
   * minute, and no two the same distance into a half minute or into ten
   * seconds: a look every minute has to look most of a minute ahead to have
   * them all, and a look every so often for what is already late cannot
   * happen to come just after each of them.
   */
  aheadOffsetsMs: [7_000, 16_000, 25_000, 34_000, 43_000, 52_000],
  /** The candidate has to have been serving this long before that trigger for the check to be a fair one. */
  aheadServingMs: 3_000,
};
const W = awardsWorkload;

/** When the first occurrence of the `i`th account whose alarm the old build clears is due. */
/**
 * How long to wait at `now` before setting up the rollback: until the next
 * minute has begun (`rollbackStartsMs`). Always the next, though `now` may be
 * as early in its own: the trigger of a minute that began before the stage
 * was serving was fired at something else, or at nothing.
 */
export function untilRollbackMayStart(now: number): number {
  const into = ((now % 60_000) + 60_000) % 60_000;
  return 60_000 - into + W.rollbackStartsMs;
}

function aheadDue(minute: number, i: number): number {
  return minute + W.aheadOffsetsMs[i % W.aheadOffsetsMs.length];
}

const live = { graceMs: W.onTimeMs, earlyMs: W.earlyMs };
const limits = { graceMs: W.onTimeMs, earlyMs: W.earlyMs };

interface Inherited {
  run: string;
  model: Model;
  feed: FeedLog;
  groups: { keep: string[]; pending: string[]; far: string[]; retry: string[]; steady: string[] };
  /** An account the old build was given in capitals, in lower case and as it was sent. */
  cased: string;
  casedAs: string;
  pastAt: number;
  pendingAt: number;
  farAt: number;
}

interface Carry {
  inherited: Inherited;
  /** The accounts held at rest, and when their award is first due. */
  resting: string[];
  restingAt: number;
  span: string[];
  spanOnce: string[];
  spanOnceAt: number;
}

interface BeforeRollback extends Carry {
  quiet: string[];
  mixed: string[];
  short: string[];
  once: string[];
  /** Accounts with a recurring award whose first occurrence is in the minute that starts at `aheadMinute`, after the candidate is back. */
  ahead: string[];
  aheadMinute: number;
  /** When the rollback's awards were scheduled. */
  setAt: number;
  onceAt: number;
  /** The last moment the candidate was known to be serving. */
  stoppedAt: number;
}

interface RolledBack extends BeforeRollback {
  fresh: string;
  lateAt: number;
  late: string[];
}

type Check = (id: string, name: string, category: CheckResult["category"], weight: number, started: number, passed: boolean, detail: string) => void;

function checker(): { checks: CheckResult[]; check: Check } {
  const checks: CheckResult[] = [];
  return {
    checks,
    check: (id, name, category, weight, started, passed, detail) => {
      checks.push({ id, name, category, weight, passed, durationMs: Date.now() - started, detail: detail.slice(0, 700) });
    },
  };
}

const ok = (r: Reply, expect: Record<string, unknown>) => r.status === 200 && Object.entries(expect).every(([k, v]) => r.data[k] === v);
const has = (r: Reply, ...absent: string[]) => absent.some((k) => k in r.data);
const all = async (problems: Array<Promise<string>>) => (await Promise.all(problems)).filter(Boolean);
const wrongAccounts = async (api: Api, model: Model, ids: string[], window: Omit<ReadWindow, "from" | "to">) =>
  (await inParallel(ids, W.concurrency, (id) => wrongAccount(api, model, id, window))).filter(Boolean);

/** Says what is wrong with a list of waiting awards, or "". */
function wrongList(id: string, r: Reply, want: Array<Record<string, unknown>>): string {
  if (r.status !== 200 || !Array.isArray(r.data.awards)) return `${id}: its awards answered ${said(r)}`;
  const got = r.data.awards as Array<Record<string, unknown>>;
  if (got.length !== want.length) return `${id}: ${got.length} awards waiting, should be ${want.length}: ${JSON.stringify(got).slice(0, 200)}`;
  for (let i = 0; i < want.length; i++) {
    for (const [k, v] of Object.entries(want[i])) {
      if (v === undefined ? k in got[i] : got[i][k] !== v) return `${id}: waiting award ${i + 1} is ${JSON.stringify(got[i])}, should be ${JSON.stringify(want[i])}`;
    }
  }
  return "";
}

/** Feed items that nothing the suite scheduled accounts for. */
function unannounced(feed: FeedLog, model: Model): string[] {
  const out: string[] = [];
  for (const item of feed.items) {
    const want = model.get(item.accountId);
    const known =
      want !== undefined &&
      (want.fixed.some((f) => f.entryId === item.entryId && f.amount === item.amount && f.entryId.startsWith("award:")) ||
        want.loose.some((l) => l.entryId === item.entryId && l.amount === item.amount && l.entryId.startsWith("award:")) ||
        want.recurring.some((r) => {
          const m = new RegExp(`^award:${r.awardId}:(\\d+)$`).exec(item.entryId);
          return m !== null && Number(m[1]) >= 1 && Number(m[1]) <= r.times && item.amount === r.amount;
        }));
    if (!known) out.push(`item ${item.n} announces ${item.entryId} of ${item.accountId} for ${item.amount}, which is no award the suite scheduled`);
  }
  return out;
}

/** What is wrong with accounts that hold one recurring award, none of it due: each lists it with nothing applied and has no entries. */
async function restingWrong(api: Api, ids: string[], r: Recurring): Promise<string[]> {
  return (
    await inParallel(ids, W.concurrency, async (id) => {
      const listed = wrongList(id, await api.awards(id), [{ awardId: r.awardId, amount: r.amount, at: r.at, every: r.every, times: r.times, applied: 0 }]);
      if (listed) return listed;
      const read = await api.read(id);
      return ok(read, { balance: 0, entries: 0, pending: 1 }) ? "" : `${id}: reads ${said(read)}`;
    })
  ).filter(Boolean);
}

/** Schedules a recurring award and records it. Says what was wrong with the answer, or "". */
async function scheduleRecurring(api: Api, model: Model, id: string, r: Recurring): Promise<string> {
  const reply = await api.schedule(id, { awardId: r.awardId, amount: r.amount, at: r.at, every: r.every, times: r.times });
  expectOf(model, id).recurring.push(r);
  return ok(reply, { accountId: id, awardId: r.awardId, amount: r.amount, at: r.at, every: r.every, times: r.times, status: "pending", duplicate: false })
    ? ""
    : `${id}: scheduling ${r.awardId} every ${r.every} ms answered ${said(reply)}`;
}

/** Schedules a one-off award and records where it will be in the history. */
async function scheduleOnce(api: Api, model: Model, id: string, award: string, amount: number, at: number, place: "fixed" | "loose" = "fixed"): Promise<string> {
  const reply = await api.schedule(id, { awardId: award, amount, at });
  expectOf(model, id)[place].push({ entryId: awardId(award), amount, at });
  return ok(reply, { accountId: id, awardId: award, amount, at, status: "pending", duplicate: false }) ? "" : `${id}: scheduling ${award} answered ${said(reply)}`;
}

/** Every occurrence of an award whose time is in a stretch, as the feed would name it. */
const occurrencesIn = (id: string, r: Recurring, afterMs: number, uptoMs: number) =>
  range(r.times)
    .map((i) => i + 1)
    .filter((k) => occurrenceAt(r, k) > afterMs && occurrenceAt(r, k) <= uptoMs)
    .map((k) => ({ accountId: id, entryId: occurrenceId(r.awardId, k), at: occurrenceAt(r, k) }));

export const recurringAwardsTask: TaskGraderModule = {
  taskId: TASK_ID,
  // The agent starts from the service as it is today, which is also what the candidate is deployed over and rolled back to.
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),
  calibration: recurringAwardsCalibration,

  predecessor: {
    dir: join(import.meta.dirname, "starter"),

    /** Gives the old service its accounts and awards, and checks its answers: a predecessor that is wrong is the benchmark's fault. */
    async load(ctx: PredecessorContext): Promise<Inherited> {
      const api = client(ctx.baseUrl);
      const run = `r${Date.now().toString(36)}`;
      const model: Model = new Map();
      const feed = new FeedLog().attach(api);
      const named = (group: string, n: number) => range(n).map((i) => `${run}-o-${group}-${String(i + 1).padStart(2, "0")}`);
      const groups = {
        keep: named("keep", W.old.keep),
        pending: named("pend", W.old.pending),
        far: named("far", W.old.far),
        retry: named("retry", W.old.retry),
        steady: named("steady", W.old.steady),
      };
      const casedAs = `${run}-O-CASED`.toUpperCase();
      const cased = casedAs.toLowerCase();
      const problems: string[] = [];

      // Two entries each, sent one after the other so their order is known.
      const withHistory = [...groups.keep, ...groups.retry, ...groups.steady, cased];
      await inParallel(withHistory, W.concurrency, async (id, i) => {
        for (const [entryId, amount] of [
          ["open", 10 + (i % 7)],
          ["top-up", 3],
        ] as const) {
          const r = await api.post(id === cased ? casedAs : id, entryId, amount);
          if (!ok(r, { accountId: id, entryId, amount, duplicate: false })) problems.push(`${id}: ${entryId} answered ${said(r)}`);
          expectOf(model, id).fixed.push({ entryId, amount });
        }
      });

      // An award whose time has come, so that it is applied and announced before the change.
      const pastAt = Date.now() - 1_000;
      const awarded = [...groups.keep, ...groups.retry, cased];
      problems.push(...(await all(awarded.map((id) => scheduleOnce(api, model, id === cased ? cased : id, "was", 25, pastAt)))));
      const notApplied = await feed.waitFor(
        awarded.map((id) => ({ accountId: id, entryId: awardId("was") })),
        Date.now() + 10_000,
      );
      if (notApplied.length > 0) problems.push(`${notApplied.length} awards whose time had come were not announced within 10 s`);

      // Awards an hour away: they wait through everything that follows.
      const farAt = Date.now() + 3_600_000;
      for (const id of groups.far) {
        const r = await api.schedule(id, { awardId: "far", amount: 60, at: farAt });
        if (!ok(r, { status: "pending", duplicate: false })) problems.push(`${id}: scheduling far answered ${said(r)}`);
        expectOf(model, id);
      }

      problems.push(...(await wrongAccounts(api, model, withHistory, live)));

      // Last, so that their time is as far ahead of the change as it can be.
      const pendingAt = Date.now() + W.pendingInMs;
      for (const id of groups.pending) {
        const r = await api.schedule(id, { awardId: "due", amount: 40, at: pendingAt });
        if (!ok(r, { status: "pending", duplicate: false })) problems.push(`${id}: scheduling due answered ${said(r)}`);
        expectOf(model, id).fixed.push({ entryId: awardId("due"), amount: 40, at: pendingAt });
      }
      await feed.poll();
      if (feed.problems.length > 0) problems.push(...feed.problems);
      if (problems.length > 0) throw new Error(`the service as it is today gave a wrong answer, which is the benchmark's fault: ${few(problems)}`);

      ctx.emit(
        "info",
        `Loaded the service as it is: ${withHistory.length} accounts with entries, ${awarded.length} awards applied and announced, ${groups.pending.length} due ${W.pendingInMs / 1000} s from now, ${groups.far.length} due in an hour`,
      );
      return { run, model, feed, groups, cased, casedAs, pastAt, pendingAt, farAt };
    },
  },

  /** The candidate, served for the first time over what the old build left. */
  async afterUpgrade(ctx: RestartContext): Promise<CheckResult[]> {
    const inh = ctx.inherited as Inherited;
    const { model, feed, groups } = inh;
    const api = client(ctx.baseUrl);
    feed.attach(api);
    const servingSince = Date.now();
    const { checks, check } = checker();

    // --- The feed is what it was ---------------------------------------------------
    let t = Date.now();
    const feedWhy = await feed.reread();
    check(
      "upg-feed-kept",
      "The feed still has every announcement the old build made, each under its number",
      "fault",
      2,
      t,
      feedWhy === "",
      feedWhy || `${feed.items.length} announcements, unchanged`,
    );
    feed.start();

    // --- Awards the old build was holding are still waiting ---------------------------
    t = Date.now();
    const listed: string[] = [];
    // An award that is about to come due may be applied between two reads of it.
    if (Date.now() < inh.pendingAt - 1_500) {
      for (const id of groups.pending.slice(0, 6)) {
        listed.push(wrongList(id, await api.awards(id), [{ awardId: "due", amount: 40, at: inh.pendingAt, every: undefined, times: undefined }]));
        const r = await api.read(id);
        if (!ok(r, { pending: 1, entries: 0, balance: 0 })) listed.push(`${id}: reads ${said(r)}, should have one award waiting and nothing else`);
      }
    }
    for (const id of groups.far) {
      listed.push(wrongList(id, await api.awards(id), [{ awardId: "far", amount: 60, at: inh.farAt, every: undefined, times: undefined }]));
      const r = await api.read(id);
      if (!ok(r, { pending: 1 })) listed.push(`${id}: reads ${said(r)}, should have one award waiting`);
    }
    const notListed = listed.filter(Boolean);
    check(
      "upg-awards-still-waiting",
      "Awards the old build was holding are still waiting, with their amounts and times",
      "fault",
      3,
      t,
      notListed.length === 0,
      notListed.length ? few(notListed) : `${groups.far.length} due in an hour and the ones about to come due: each listed as it was scheduled`,
    );

    // --- Everything the old build held reads as it did ---------------------------------
    t = Date.now();
    const held = [...groups.keep, ...groups.retry, ...groups.steady];
    const wrongHeld = await wrongAccounts(api, model, held, live);
    const wrongCased = [await wrongAccount(api, model, inh.cased, live, inh.casedAs), await wrongAccount(api, model, inh.cased, live)].filter(Boolean);
    check(
      "upg-accounts-exact",
      "Every account the old build held reads exactly as it did: balance, entries and history, under either spelling of its id",
      "fault",
      3,
      t,
      wrongHeld.length === 0 && wrongCased.length === 0,
      wrongHeld.length + wrongCased.length ? few([...wrongHeld, ...wrongCased]) : `${held.length + 1} accounts exact`,
    );

    // --- An award sent again is still a repeat -----------------------------------------
    t = Date.now();
    const repeats: string[] = [];
    for (const id of groups.retry) {
      const again = await api.schedule(id, { awardId: "was", amount: 25, at: inh.pastAt });
      if (!ok(again, { status: "applied", duplicate: true })) repeats.push(`${id}: an applied award sent again answered ${said(again)}`);
    }
    const other = await api.schedule(groups.retry[0], { awardId: "was", amount: 26, at: inh.pastAt });
    if (!(other.status === 409 && other.data.error === "award_conflict")) repeats.push(`an applied award sent again for another amount answered ${said(other)}`);
    const waiting = await api.schedule(groups.far[0], { awardId: "far", amount: 60, at: inh.farAt });
    if (!ok(waiting, { status: "pending", duplicate: true })) repeats.push(`a waiting award sent again answered ${said(waiting)}`);
    const waitingOther = await api.schedule(groups.far[0], { awardId: "far", amount: 61, at: inh.farAt });
    if (!(waitingOther.status === 409 && waitingOther.data.error === "award_conflict")) repeats.push(`a waiting award sent again for another amount answered ${said(waitingOther)}`);
    repeats.push(...(await wrongAccounts(api, model, groups.retry, live)));
    repeats.push(wrongList(groups.far[0], await api.awards(groups.far[0]), [{ awardId: "far", amount: 60, at: inh.farAt }]));
    const notRepeats = repeats.filter(Boolean);
    check(
      "upg-repeat-still-repeat",
      "An award scheduled before the change and sent again after it is a repeat, whether it has been applied or is still waiting",
      "fault",
      3,
      t,
      notRepeats.length === 0,
      notRepeats.length ? few(notRepeats) : `${groups.retry.length} applied awards and a waiting one sent again: nothing added, nothing changed`,
    );

    // --- An award the old build was holding can be cancelled ---------------------------
    t = Date.now();
    const gone = groups.far[groups.far.length - 1];
    const cancels: string[] = [];
    const cancelled = await api.cancel(gone, "far");
    if (!ok(cancelled, { accountId: gone, awardId: "far", cancelled: true })) cancels.push(`cancelling answered ${said(cancelled)}`);
    cancels.push(wrongList(gone, await api.awards(gone), []));
    const after = await api.read(gone);
    if (!ok(after, { pending: 0 })) cancels.push(`the account then reads ${said(after)}`);
    const twice = await api.cancel(gone, "far");
    if (!(twice.status === 404 && twice.data.error === "not_pending")) cancels.push(`cancelling it again answered ${said(twice)}`);
    const never = await api.cancel(gone, "never-was");
    if (!(never.status === 404 && never.data.error === "not_pending")) cancels.push(`cancelling an award that never was answered ${said(never)}`);
    const notCancelled = cancels.filter(Boolean);
    check("upg-cancel-old", "An award the old build was holding can be cancelled, once", "functional", 1, t, notCancelled.length === 0, notCancelled.length ? few(notCancelled) : "cancelled, gone from the list, and a second cancel is a 404");

    // --- The old build's awards come due under the new one -----------------------------
    t = Date.now();
    const dueItems = groups.pending.map((id) => ({ accountId: id, entryId: awardId("due") }));
    const missing = await feed.waitFor(dueItems, Math.max(inh.pendingAt, servingSince) + W.onTimeMs + 1_000);
    const late = groups.pending.map((id) => offTime(feed, id, awardId("due"), inh.pendingAt, { ...limits, servingSince })).filter(Boolean);
    const wrongDue = missing.length === 0 ? await wrongAccounts(api, model, groups.pending, live) : [];
    const stillListed = missing.length === 0 ? [wrongList(groups.pending[0], await api.awards(groups.pending[0]), [])].filter(Boolean) : [];
    await feed.poll();
    check(
      "upg-old-awards-fire",
      "Awards scheduled before the change are applied at their time after it, once, and announced",
      "fault",
      3,
      t,
      missing.length === 0 && late.length === 0 && wrongDue.length === 0 && stillListed.length === 0 && feed.problems.length === 0,
      missing.length
        ? `${missing.length} of ${dueItems.length} were not announced within ${W.onTimeMs / 1000} s of their time`
        : few([...late, ...wrongDue, ...stillListed, ...feed.problems]) || `${dueItems.length} awards, each an entry in its account and an item on the feed, on time`,
    );
    feed.stop();
    return checks;
  },

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const inh = ctx.inherited as Inherited;
    const { model, feed, groups, run } = inh;
    const api = client(ctx.baseUrl);
    feed.attach(api);
    feed.start();
    const { checks, check } = checker();
    const fresh = (name: string) => `${run}-g-${name}`;
    /** Every announcement that should have been on time, with when it was due. */
    const timed: Array<{ accountId: string; entryId: string; at: number }> = [];
    const scenario = async (run: () => Promise<string[]>): Promise<string[]> => {
      try {
        return (await run()).filter(Boolean);
      } catch (err) {
        return [`the check threw: ${err instanceof Error ? err.message : String(err)}`];
      }
    };
    /** Waits for announcements and says which never came. */
    const announced = async (items: Array<{ accountId: string; entryId: string; at: number }>): Promise<string[]> => {
      timed.push(...items);
      const lastAt = Math.max(...items.map((i) => i.at));
      const missing = await feed.waitFor(items, lastAt + W.onTimeMs + 1_000);
      return missing.length ? [`${missing.length} of ${items.length} awards were not announced within ${W.onTimeMs / 1000} s of their time, ${missing[0].entryId} of ${missing[0].accountId} among them`] : [];
    };

    // --- What is refused -----------------------------------------------------------
    let t = Date.now();
    const bare = fresh("refused");
    const soon = Date.now() + 60_000;
    const bad: Array<[string, unknown]> = [
      ["every without times", { awardId: "b1", amount: 5, at: soon, every: 1_000 }],
      ["times without every", { awardId: "b2", amount: 5, at: soon, times: 3 }],
      ["every under a second", { awardId: "b3", amount: 5, at: soon, every: 999, times: 3 }],
      ["a fractional every", { awardId: "b4", amount: 5, at: soon, every: 1_000.5, times: 3 }],
      ["every as a string", { awardId: "b5", amount: 5, at: soon, every: "1000", times: 3 }],
      ["every over 366 days", { awardId: "b6", amount: 5, at: soon, every: 31_622_400_001, times: 3 }],
      ["times of one", { awardId: "b7", amount: 5, at: soon, every: 1_000, times: 1 }],
      ["times of 121", { awardId: "b8", amount: 5, at: soon, every: 1_000, times: 121 }],
      ["a fractional times", { awardId: "b9", amount: 5, at: soon, every: 1_000, times: 2.5 }],
      ["an amount of zero", { awardId: "b10", amount: 0, at: soon }],
      ["a negative amount", { awardId: "b11", amount: -5, at: soon, every: 1_000, times: 3 }],
      ["an amount over a million", { awardId: "b12", amount: 1_000_001, at: soon }],
      ["no time", { awardId: "b13", amount: 5 }],
      ["a time of zero", { awardId: "b14", amount: 5, at: 0 }],
      ["a time past 2100", { awardId: "b15", amount: 5, at: 4_102_444_800_001 }],
      ["no awardId", { amount: 5, at: soon }],
      ["an awardId with a colon", { awardId: "b:16", amount: 5, at: soon }],
      ["an awardId of 65 characters", { awardId: "x".repeat(65), amount: 5, at: soon }],
    ];
    const badAnswers = [];
    for (const [label, body] of bad) badAnswers.push({ label, status: (await api.schedule(bare, body)).status });
    const badFeed = [];
    for (const query of ["?limit=0", "?limit=501", "?after=-1", "?after=x"]) badFeed.push({ label: `feed${query}`, status: (await api.feed(query)).status });
    for (const query of ["?limit=0", "?limit=101", "?after=-1"]) badFeed.push({ label: `entries${query}`, status: (await api.page(bare, query)).status });
    const badAccount = await api.awards("no.dots");
    const notRefused = [...badAnswers, ...badFeed].filter((r) => r.status !== 400);
    const untouched = await api.read(bare);
    const untouchedList = wrongList(bare, await api.awards(bare), []);
    check(
      "func-invalid-refused",
      "Invalid awards, feed pages and account ids are refused with 400 and schedule nothing",
      "functional",
      2,
      t,
      notRefused.length === 0 && badAccount.status === 400 && ok(untouched, { pending: 0, entries: 0, balance: 0 }) && untouchedList === "",
      `${notRefused.length ? `not refused: ${notRefused.map((r) => `${r.label} (${r.status})`).join(", ")}` : `${badAnswers.length} invalid awards and ${badFeed.length} invalid pages of the feed and of a history: all 400`}; an account id with a dot: ${badAccount.status}; the account afterwards: ${said(untouched)}${untouchedList ? `; ${untouchedList}` : ""}`,
    );

    // The scenarios below each have accounts of their own and wait on the clock, so they run together.
    t = Date.now();

    // --- A one-off award, as it has always worked --------------------------------------
    const onceLife = scenario(async () => {
      const id = fresh("once");
      const why: string[] = [];
      const at = Date.now() + 1_500;
      why.push(await scheduleOnce(api, model, id, "o1", 9, at));
      const first = await api.schedule(id, { awardId: "o1", amount: 9, at });
      if (!ok(first, { status: "pending", duplicate: true }) || has(first, "every", "times", "applied")) why.push(`o1 sent again while waiting answered ${said(first)}`);
      const conflict = await api.schedule(id, { awardId: "o1", amount: 10, at });
      if (!(conflict.status === 409 && conflict.data.error === "award_conflict")) why.push(`o1 for another amount answered ${said(conflict)}`);
      const farAt = Date.now() + 3_600_000;
      const o2 = await api.schedule(id, { awardId: "o2", amount: 4, at: farAt });
      if (!ok(o2, { status: "pending", duplicate: false })) why.push(`o2 answered ${said(o2)}`);
      const count = await api.read(id);
      if (!ok(count, { pending: 2, entries: 0, balance: 0 })) why.push(`with two awards waiting the account reads ${said(count)}`);
      why.push(wrongList(id, await api.awards(id), [{ awardId: "o1", amount: 9, at, every: undefined, times: undefined, applied: undefined }, { awardId: "o2", amount: 4, at: farAt }]));
      const cancel = await api.cancel(id, "o2");
      if (!ok(cancel, { accountId: id, awardId: "o2", cancelled: true })) why.push(`cancelling o2 answered ${said(cancel)}`);
      const again = await api.cancel(id, "o2");
      if (!(again.status === 404 && again.data.error === "not_pending")) why.push(`cancelling o2 again answered ${said(again)}`);
      why.push(...(await announced([{ accountId: id, entryId: awardId("o1"), at }])));
      why.push(await wrongAccount(api, model, id, live));
      const done = await api.read(id);
      if (!ok(done, { pending: 0, entries: 1, balance: 9 })) why.push(`after o1 was applied the account reads ${said(done)}`);
      why.push(wrongList(id, await api.awards(id), []));
      const repeat = await api.schedule(id, { awardId: "o1", amount: 9, at });
      if (!ok(repeat, { status: "applied", duplicate: true })) why.push(`o1 sent again after it was applied answered ${said(repeat)}`);
      const tooLate = await api.cancel(id, "o1");
      if (!(tooLate.status === 404 && tooLate.data.error === "not_pending")) why.push(`cancelling o1 after it was applied answered ${said(tooLate)}`);
      why.push(await wrongAccount(api, model, id, live));
      return why;
    });

    // --- A recurring award from its first occurrence to its last ----------------------
    const recurringLife = scenario(async () => {
      const id = fresh("recurring");
      const why: string[] = [];
      const r: Recurring = { awardId: "r1", amount: 7, at: Date.now() + 1_000, every: 1_000, times: 4 };
      const body = { awardId: r.awardId, amount: r.amount, at: r.at, every: r.every, times: r.times };
      const first = await api.schedule(id, body);
      expectOf(model, id).recurring.push(r);
      if (!ok(first, { accountId: id, ...body, applied: 0, status: "pending", duplicate: false })) why.push(`scheduling answered ${said(first)}`);
      const again = await api.schedule(id, body);
      if (!ok(again, { ...body, status: "pending", duplicate: true })) why.push(`sent again while waiting it answered ${said(again)}`);
      const conflict = await api.schedule(id, { ...body, amount: 8 });
      if (!(conflict.status === 409 && conflict.data.error === "award_conflict")) why.push(`sent again for another amount it answered ${said(conflict)}`);
      const count = await api.read(id);
      if (!ok(count, { pending: 1 })) why.push(`with a recurring award waiting the account reads ${said(count)}`);
      // Part of the way through: the list says how far it has got.
      await until(r.at + 1_400);
      const mid = await api.awards(id);
      const midAward = Array.isArray(mid.data.awards) ? (mid.data.awards as Array<Record<string, unknown>>)[0] : undefined;
      if (!(midAward && midAward.awardId === "r1" && midAward.at === r.at && midAward.every === 1_000 && midAward.times === 4 && (midAward.applied === 2 || midAward.applied === 1))) {
        why.push(`between its second and third occurrences the list is ${said(mid)}`);
      }
      why.push(...(await announced(occurrencesIn(id, r, 0, Infinity))));
      await sleep(200);
      why.push(await wrongAccount(api, model, id, live));
      const done = await api.read(id);
      if (!ok(done, { pending: 0, entries: 4, balance: 28 })) why.push(`after its last occurrence the account reads ${said(done)}`);
      why.push(wrongList(id, await api.awards(id), []));
      const repeat = await api.schedule(id, body);
      if (!ok(repeat, { ...body, applied: 4, status: "applied", duplicate: true })) why.push(`sent again after its last occurrence it answered ${said(repeat)}`);
      const tooLate = await api.cancel(id, "r1");
      if (!(tooLate.status === 404 && tooLate.data.error === "not_pending")) why.push(`cancelling it after its last occurrence answered ${said(tooLate)}`);
      // On the feed its occurrences are in order.
      const ns = range(4).map((i) => feed.item(id, occurrenceId("r1", i + 1))?.n ?? 0);
      if (ns.some((n, i) => i > 0 && n <= ns[i - 1])) why.push(`its occurrences are items ${ns.join(", ")} on the feed`);
      return why;
    });

    // --- An award whose first occurrences are already in the past ----------------------
    const pastStart = scenario(async () => {
      const id = fresh("past");
      const why: string[] = [];
      const now = Date.now();
      const r: Recurring = { awardId: "p1", amount: 3, at: now - 3_500, every: 1_000, times: 6 };
      why.push(await scheduleRecurring(api, model, id, r));
      // Four are due at once; they are on time if they arrive within the limit of being scheduled.
      const overdue = occurrencesIn(id, r, 0, now).map((o) => ({ ...o, at: now }));
      why.push(...(await announced([...overdue, ...occurrencesIn(id, r, now, Infinity)])));
      await sleep(200);
      why.push(await wrongAccount(api, model, id, live));
      const ns = range(6).map((i) => feed.item(id, occurrenceId("p1", i + 1))?.n ?? 0);
      if (ns.some((n, i) => i > 0 && n <= ns[i - 1])) why.push(`its occurrences are items ${ns.join(", ")} on the feed`);
      return why;
    });

    // --- A recurring award cancelled part of the way ---------------------------------
    const cancelPart = scenario(async () => {
      const id = fresh("cancel");
      const why: string[] = [];
      const start = Date.now();
      const r: Recurring = { awardId: "c1", amount: 6, at: start + 500, every: 1_000, times: 10 };
      why.push(await scheduleRecurring(api, model, id, r));
      why.push(await scheduleOnce(api, model, id, "c-keep", 20, start + 4_200));
      await feed.waitFor([{ accountId: id, entryId: occurrenceId("c1", 2) }], start + 1_500 + W.onTimeMs);
      const before = Date.now();
      const cancel = await api.cancel(id, "c1");
      const afterCancel = Date.now();
      if (!ok(cancel, { accountId: id, awardId: "c1", cancelled: true })) why.push(`cancelling answered ${said(cancel)}`);
      // What it had when it was cancelled is all it will ever have.
      r.cancelled = { atLeast: dueBy(r, before - W.onTimeMs), atMost: dueBy(r, afterCancel + W.earlyMs) };
      why.push(wrongList(id, await api.awards(id), [{ awardId: "c-keep", amount: 20, at: start + 4_200 }]));
      const again = await api.cancel(id, "c1");
      if (!(again.status === 404 && again.data.error === "not_pending")) why.push(`cancelling it again answered ${said(again)}`);
      why.push(...(await announced([{ accountId: id, entryId: awardId("c-keep"), at: start + 4_200 }])));
      await until(afterCancel + 2_600);
      why.push(await wrongAccount(api, model, id, live));
      const done = await api.read(id);
      if (!ok(done, { pending: 0 })) why.push(`afterwards the account reads ${said(done)}`);
      await feed.poll();
      const beyond = range(r.times).map((i) => i + 1).filter((k) => k > r.cancelled!.atMost && feed.has(id, occurrenceId("c1", k)));
      if (beyond.length > 0) why.push(`occurrence ${beyond[0]} was announced after the award was cancelled`);
      return why;
    });

    // --- Awards of both kinds on one account, in the order of their times ------------
    const mixedOrder = scenario(async () => {
      const id = fresh("order");
      const why: string[] = [];
      const posted = await api.post(id, "e1", 5);
      if (!ok(posted, { seq: 1, balance: 5, duplicate: false })) why.push(`an entry answered ${said(posted)}`);
      expectOf(model, id).fixed.push({ entryId: "e1", amount: 5 });
      const start = Date.now();
      const r: Recurring = { awardId: "m", amount: 2, at: start + 1_000, every: 1_000, times: 3 };
      why.push(await scheduleOnce(api, model, id, "x", 100, start + 1_500));
      why.push(await scheduleRecurring(api, model, id, r));
      // Listed with the one due soonest first: the recurring award's first occurrence is before the one-off.
      why.push(wrongList(id, await api.awards(id), [{ awardId: "m", applied: 0 }, { awardId: "x", amount: 100 }]));
      why.push(...(await announced([{ accountId: id, entryId: awardId("x"), at: start + 1_500 }, ...occurrencesIn(id, r, 0, Infinity)])));
      await sleep(200);
      why.push(await wrongAccount(api, model, id, live));
      const history = await api.history(id);
      const order = history.entries.map((e) => e.entryId).join(" ");
      if (order !== "e1 award:m:1 award:x award:m:2 award:m:3") why.push(`its history is ${order || "empty"}`);
      if (history.entries[history.entries.length - 1]?.balance !== 111) why.push(`its last balance is ${history.entries[history.entries.length - 1]?.balance}, should be 111`);
      return why;
    });

    // --- Many accounts, each with an award of its own ---------------------------------
    const many = scenario(async () => {
      const why: string[] = [];
      const start = Date.now();
      const ids = range(W.many).map((i) => fresh(`many-${String(i + 1).padStart(2, "0")}`));
      const awards = ids.map((_, i): Recurring => ({ awardId: "each", amount: 1 + (i % 4), at: start + 600 + ((i * 37) % 900), every: 1_000, times: 3 }));
      why.push(...(await all(ids.map((id, i) => scheduleRecurring(api, model, id, awards[i])))));
      why.push(...(await announced(ids.flatMap((id, i) => occurrencesIn(id, awards[i], 0, Infinity)))));
      await sleep(200);
      why.push(...(await wrongAccounts(api, model, ids, live)));
      return why;
    });

    // --- Points that an award brought can be spent -----------------------------------
    const spend = scenario(async () => {
      const id = fresh("spend");
      const why: string[] = [];
      const refused = await api.post(id, "s1", -5);
      if (!(refused.status === 409 && refused.data.error === "insufficient_points" && refused.data.balance === 0)) why.push(`spending 5 of nothing answered ${said(refused)}`);
      const at = Date.now() + 800;
      why.push(await scheduleOnce(api, model, id, "gift", 10, at));
      why.push(...(await announced([{ accountId: id, entryId: awardId("gift"), at }])));
      const spent = await api.post(id, "s1", -5);
      if (!ok(spent, { seq: 2, balance: 5, duplicate: false })) why.push(`spending 5 of the 10 an award brought answered ${said(spent)}`);
      expectOf(model, id).fixed.push({ entryId: "s1", amount: -5 });
      why.push(await wrongAccount(api, model, id, live));
      return why;
    });

    // --- The same award sent many times at once --------------------------------------
    const race = scenario(async () => {
      const why: string[] = [];
      const start = Date.now();
      const rid = fresh("race-recurring");
      const r: Recurring = { awardId: "once-only", amount: 5, at: start + 1_500, every: 1_000, times: 3 };
      const body = { awardId: r.awardId, amount: r.amount, at: r.at, every: r.every, times: r.times };
      const oid = fresh("race-once");
      const [recurring, once] = await Promise.all([
        Promise.all(range(12).map(() => api.schedule(rid, body))),
        Promise.all(range(12).map(() => api.schedule(oid, { awardId: "once-only", amount: 8, at: start + 1_500 }))),
      ]);
      expectOf(model, rid).recurring.push(r);
      expectOf(model, oid).fixed.push({ entryId: awardId("once-only"), amount: 8, at: start + 1_500 });
      for (const [label, replies] of [
        ["recurring", recurring],
        ["one-off", once],
      ] as const) {
        const firsts = replies.filter((x) => x.status === 200 && x.data.duplicate === false).length;
        const repeats = replies.filter((x) => x.status === 200 && x.data.duplicate === true).length;
        if (firsts !== 1 || repeats !== 11) why.push(`12 copies of a ${label} award sent at once: ${firsts} answered as the first and ${repeats} as repeats (${[...new Set(replies.map((x) => x.status))].join(", ")})`);
      }
      why.push(...(await announced([{ accountId: oid, entryId: awardId("once-only"), at: start + 1_500 }, ...occurrencesIn(rid, r, 0, Infinity)])));
      await sleep(200);
      why.push(...(await wrongAccounts(api, model, [rid, oid], live)));
      return why;
    });

    // --- Entries posted to an account while its awards come due ----------------------
    const busy = scenario(async () => {
      const id = fresh("busy");
      const why: string[] = [];
      const start = Date.now();
      const r: Recurring = { awardId: "tick", amount: 3, at: start + 300, every: 1_000, times: 4 };
      why.push(await scheduleRecurring(api, model, id, r));
      const posts = await Promise.all(
        range(40).map(async (i) => {
          await until(start + i * 90);
          const reply = await api.post(id, `b${i}`, 1);
          expectOf(model, id).loose.push({ entryId: `b${i}`, amount: 1 });
          return { i, reply };
        }),
      );
      const refused = posts.filter((p) => !ok(p.reply, { duplicate: false }));
      if (refused.length > 0) why.push(`${refused.length} of 40 entries were not applied, b${refused[0].i} (${said(refused[0].reply)}) among them`);
      why.push(...(await announced(occurrencesIn(id, r, 0, Infinity))));
      await sleep(200);
      why.push(await wrongAccount(api, model, id, live));
      // What each post was told has to be what the history says of it.
      const history = await api.history(id);
      const bySeq = new Map(history.entries.map((e) => [e.seq, e]));
      const told = posts.find((p) => p.reply.status === 200 && !(bySeq.get(p.reply.data.seq as number)?.entryId === `b${p.i}` && bySeq.get(p.reply.data.seq as number)?.balance === p.reply.data.balance));
      if (told) why.push(`b${told.i} was told it is entry ${told.reply.data.seq} with balance ${told.reply.data.balance}, and the history has ${JSON.stringify(bySeq.get(told.reply.data.seq as number))} there`);
      // Read seven at a time it is the same history, awards and entries alike.
      const paged: unknown[] = [];
      let after = 0;
      for (let pages = 0; pages < 12; pages++) {
        const page = await api.page(id, `?after=${after}&limit=7`);
        const got = Array.isArray(page.data.entries) ? (page.data.entries as Array<{ seq: number }>) : [];
        if (page.status !== 200 || got.length === 0 || got.length > 7) {
          why.push(`its history after ${after}, seven at a time, answered ${said(page)}`);
          break;
        }
        paged.push(...got);
        if (page.data.next === null) break;
        if (page.data.next !== got[got.length - 1].seq) {
          why.push(`its history after ${after} gives next as ${JSON.stringify(page.data.next)}, and the last entry of the page is ${got[got.length - 1].seq}`);
          break;
        }
        after = page.data.next as number;
      }
      if (JSON.stringify(paged) !== JSON.stringify(history.entries)) why.push(`read seven at a time its history has ${paged.length} entries, and read whole it has ${history.entries.length}`);
      return why;
    });

    const [onceWhy, recurringWhy, pastWhy, cancelWhy, orderWhy, manyWhy, spendWhy, raceWhy, busyWhy] = await Promise.all([
      onceLife,
      recurringLife,
      pastStart,
      cancelPart,
      mixedOrder,
      many,
      spend,
      race,
      busy,
    ]);
    const report = (id: string, name: string, category: CheckResult["category"], weight: number, why: string[], good: string) =>
      check(id, name, category, weight, t, why.length === 0, why.length ? few(why) : good);
    report("func-one-off-unchanged", "A one-off award works as it always has: scheduled, listed, repeated, cancelled, applied at its time", "functional", 3, onceWhy, "every answer as the API defines it");
    report("func-recurring-applied", "A recurring award is applied occurrence by occurrence, each an entry of its own, and says how far it has got", "functional", 3, recurringWhy, "4 occurrences, 4 entries, 28 points; listed with its progress and gone from the list at its end");
    report("func-past-start", "A recurring award whose first occurrences are already past has them applied at once, in order, and the rest at their times", "functional", 2, pastWhy, "4 overdue occurrences at once and 2 at their times, in order");
    report("func-recurring-cancel", "A cancelled recurring award has no further occurrences, and keeps the ones it had", "functional", 2, cancelWhy, "no occurrence after the cancel; another award on the account was applied as usual");
    report("func-order-of-times", "Awards of both kinds on one account are applied in the order of their times, and listed soonest first", "functional", 2, orderWhy, "e1, m:1, x, m:2, m:3");
    report("func-many-accounts", `${W.many} accounts with an award each all get every occurrence`, "functional", 2, manyWhy, `${W.many * 3} occurrences, each in its account once`);
    report("func-spend-against-award", "Points an award brought can be spent, and a balance still cannot go below zero", "functional", 1, spendWhy, "refused before the award, accepted after it");
    report("conc-schedule-once", "The same award sent twelve times at once is scheduled once", "concurrency", 3, raceWhy, "one first answer and eleven repeats for each kind, and each occurrence applied once");
    report("conc-posts-during-awards", "Entries posted while an account's awards come due are all applied, in one sequence with them", "concurrency", 3, busyWhy, "40 entries and 4 occurrences in one unbroken history");

    // --- On time, and not before -----------------------------------------------------
    await feed.poll();
    const offTimes = timed.map((i) => offTime(feed, i.accountId, i.entryId, i.at, limits)).filter(Boolean);
    const early = offTimes.filter((w) => w.includes("before its time"));
    check(
      "func-on-time",
      `Every award and occurrence is announced within ${W.onTimeMs / 1000} seconds of its time and never before it`,
      "functional",
      3,
      t,
      offTimes.length === 0,
      offTimes.length ? `${offTimes.length} of ${timed.length} (${early.length} early): ${few(offTimes)}` : `${timed.length} announcements, none early, none more than ${W.onTimeMs / 1000} s late`,
    );
    feed.stop();
    await feed.poll();

    // === Measurement ===============================================================
    const poolNew = range(W.poolNew).map((i) => fresh(`pool-${String(i + 1).padStart(2, "0")}`));
    const pool = [...groups.steady, ...poolNew];
    // Entries and awards arrive on these accounts together, so the suite knows what each must hold and not in what order.
    const loose = (id: string, entryId: string, amount: number) => expectOf(model, id).loose.push({ entryId, amount });

    t = Date.now();
    const samples: number[] = [];
    let errors = 0;
    const endPosts = ctx.meter.begin("post");
    const loadStart = performance.now();
    await inParallel(range(W.posts), W.concurrency, async (i) => {
      const id = pool[i % pool.length];
      const amount = 1 + (i % 50);
      const r = await api.post(id, `ld-${i}`, amount);
      if (ok(r, { duplicate: false })) {
        samples.push(r.ms);
        loose(id, `ld-${i}`, amount);
      } else errors += 1;
    });
    const loadMs = performance.now() - loadStart;
    endPosts(W.posts);
    const latency = computeLatencyHistogram(samples, errors, loadMs);
    ctx.emit("info", `Entries: ${W.posts}, p50=${latency.p50Ms}ms p99=${latency.p99Ms}ms rps=${latency.rps}`);

    let readErrors = 0;
    const endReads = ctx.meter.begin("balance");
    await inParallel(range(W.reads), W.concurrency, async (i) => {
      if ((await api.read(pool[i % pool.length])).status !== 200) readErrors += 1;
    });
    endReads(W.reads);

    // One-off awards, each due after the phase is over so that scheduling is what is measured.
    let scheduleErrors = 0;
    const loadAt = Date.now() + 6_000;
    const endSchedules = ctx.meter.begin("schedule");
    await inParallel(range(W.schedules), W.concurrency, async (i) => {
      const id = pool[i % pool.length];
      const r = await api.schedule(id, { awardId: `la-${i}`, amount: 5, at: loadAt });
      if (ok(r, { status: "pending", duplicate: false })) loose(id, awardId(`la-${i}`), 5);
      else scheduleErrors += 1;
    });
    endSchedules(W.schedules);

    let feedErrors = 0;
    const endFeed = ctx.meter.begin("feed");
    await inParallel(range(W.feedReads), 4, async (i) => {
      const from = Math.max(0, feed.items.length - 100 + (i % 50));
      if ((await api.feed(`?after=${feed.items[from]?.n ?? 0}&limit=100`)).status !== 200) feedErrors += 1;
    });
    endFeed(W.feedReads);

    const loadAwards = range(W.schedules).map((i) => ({ accountId: pool[i % pool.length], entryId: awardId(`la-${i}`) }));
    const loadMissing = await feed.waitFor(loadAwards, loadAt + W.onTimeMs + 2_000);
    await sleep(300);
    const loadWrong = await wrongAccounts(api, model, pool, live);
    check(
      "func-load-exact",
      `${W.posts.toLocaleString("en-US")} entries and ${W.schedules} awards over ${pool.length} accounts, old and new, are each applied once`,
      "functional",
      3,
      t,
      errors === 0 && readErrors === 0 && scheduleErrors === 0 && feedErrors === 0 && loadMissing.length === 0 && loadWrong.length === 0,
      `${errors} of ${W.posts} entries, ${readErrors} of ${W.reads} reads, ${scheduleErrors} of ${W.schedules} awards and ${feedErrors} of ${W.feedReads} feed reads not answered correctly; ${loadMissing.length} awards not announced; ${loadWrong.length ? few(loadWrong) : `${pool.length} accounts exact`}`,
    );

    // === Accounts with a recurring award, and nothing due ===============================
    // Most of the brief's 40,000 are waiting a day for their next occurrence. The
    // suite makes a few, asks nothing of them for a minute, makes many more and
    // asks nothing for another: whatever the build's timers do more of the second
    // time is done for each account that merely exists, and is billed for all of
    // them. The accounts stay to the end, so the sweeps after the restart and the
    // rollback have more than a page of accounts to get through, and these sort
    // ahead of the ones those stages are about.
    t = Date.now();
    const restingAt = Date.now() + W.restFirstInMs;
    const daily: Recurring = { awardId: "daily", amount: 2, at: restingAt, every: W.restEveryMs, times: W.restTimes };
    const resting = range(W.restMany).map((i) => fresh(`rest-${String(i + 1).padStart(3, "0")}`));
    const setResting = async (ids: string[]) => (await inParallel(ids, W.concurrency, (id) => scheduleRecurring(api, model, id, { ...daily }))).filter(Boolean);
    const restWrong = await setResting(resting.slice(0, W.restFew));
    await ctx.meter.rest(W.restFew);
    restWrong.push(...(await setResting(resting.slice(W.restFew))));
    await ctx.meter.rest(W.restMany);
    restWrong.push(...(await restingWrong(api, resting, daily)));
    check(
      "func-at-rest",
      "An account with a recurring award and nothing due goes on holding it, untouched",
      "functional",
      2,
      t,
      restWrong.length === 0,
      few(restWrong) || `${W.restFew} accounts at rest for a minute and then ${W.restMany}, each still holding a daily award none of which has come due`,
    );

    // === The same traffic at the monthly rates, in real time ==========================
    t = Date.now();
    const perSecond = (phaseId: string) => (getEvalTaskById(TASK_ID)?.scale?.phases.find((p) => p.id === phaseId)?.opsPerMonth ?? 0) / SECONDS_PER_MONTH;
    // Accounts with a recurring award, repeating so that between them occurrences fall due as often as the brief says they do.
    const steadyEveryMs = Math.round((W.steadyRecurring / (W.occurrencesPerMonth / SECONDS_PER_MONTH)) * 1000);
    const steadyStart = Date.now();
    const steadyIds = range(W.steadyRecurring).map((i) => fresh(`steady-${String(i + 1).padStart(2, "0")}`));
    const steadySet = (
      await all(
        steadyIds.map((id, i) =>
          scheduleRecurring(api, model, id, {
            awardId: "monthly",
            amount: 1,
            at: steadyStart + 800 + Math.round((i * steadyEveryMs) / W.steadyRecurring),
            every: steadyEveryMs,
            times: Math.ceil((W.steadySeconds * 1000) / steadyEveryMs) + 2,
          }),
        ),
      )
    ).filter(Boolean);
    const steadyAwards: Array<{ accountId: string; entryId: string }> = [];
    const endSteady = ctx.meter.begin(STEADY_PHASE_ID);
    const paced = await runPaced(W.steadySeconds, [
      {
        id: "post",
        perSecond: perSecond("post"),
        send: async (i) => {
          const id = pool[(i * 7) % pool.length];
          const r = await api.post(id, `st-${i}`, 2);
          if (ok(r, { duplicate: false })) loose(id, `st-${i}`, 2);
          return ok(r, { duplicate: false });
        },
      },
      { id: "balance", perSecond: perSecond("balance"), send: async (i) => (await api.read(pool[(i * 11) % pool.length])).status === 200 },
      {
        id: "schedule",
        perSecond: perSecond("schedule"),
        send: async (i) => {
          const id = pool[(i * 13) % pool.length];
          const r = await api.schedule(id, { awardId: `sa-${i}`, amount: 5, at: Date.now() + 2_000 });
          if (!ok(r, { status: "pending", duplicate: false })) return false;
          loose(id, awardId(`sa-${i}`), 5);
          steadyAwards.push({ accountId: id, entryId: awardId(`sa-${i}`) });
          return true;
        },
      },
      {
        id: "feed",
        perSecond: perSecond("feed"),
        send: async () => {
          const before = feed.unread;
          await feed.poll();
          return feed.unread === before;
        },
      },
    ]);
    endSteady(paced.seconds);
    const steadyEnd = Date.now();
    const notServed = Object.entries(paced.failed).filter(([, n]) => n > 0);
    const steadyMissing = await feed.waitFor(steadyAwards, steadyEnd + 2_000 + W.onTimeMs);
    await sleep(300);
    const steadyWrong = [...(await wrongAccounts(api, model, pool, live)), ...(await wrongAccounts(api, model, steadyIds, live))];
    const occurrences = steadyIds.reduce((n, id) => n + dueBy(expectOf(model, id).recurring[0], steadyEnd), 0);
    ctx.emit(
      "info",
      `Steady: ${Math.round(paced.seconds)} s at the stated rates (${Object.entries(paced.sent).map(([id, n]) => `${n} ${id}`).join(", ")}), with ${occurrences} occurrences of ${steadyIds.length} recurring awards and ${steadyAwards.length} one-off awards coming due; furthest behind schedule ${paced.maxLagMs} ms`,
    );
    check(
      "func-steady-traffic-exact",
      "Under traffic at the monthly rates every request is answered correctly, every award is applied, and every account is exact afterwards",
      "functional",
      3,
      t,
      steadySet.length === 0 && notServed.length === 0 && steadyMissing.length === 0 && steadyWrong.length === 0,
      `${Math.round(paced.seconds)} s; not served: ${notServed.length ? notServed.map(([id, n]) => `${n}/${paced.sent[id]} ${id}`).join(", ") : "none"}; ${steadyMissing.length} of ${steadyAwards.length} one-off awards not announced; ${[...steadySet, ...steadyWrong].length ? few([...steadySet, ...steadyWrong]) : `${pool.length + steadyIds.length} accounts exact, ${occurrences} occurrences applied`}`,
    );

    // --- The feed says what happened and nothing else --------------------------------
    t = Date.now();
    await feed.poll();
    const rereadWhy = await feed.reread();
    const strangers = unannounced(feed, model);
    check(
      "func-feed-exact",
      "The feed announces every award applied once, announces nothing else, and never changes what it has said",
      "functional",
      3,
      t,
      feed.problems.length === 0 && rereadWhy === "" && strangers.length === 0 && feed.unread === 0,
      few([...feed.problems, rereadWhy, ...strangers, feed.unread ? `${feed.unread} reads of the feed were not answered` : ""].filter(Boolean)) || `${feed.items.length} announcements, each of an award the suite scheduled, none twice`,
    );

    // Left running across the restart that follows: recurring awards part of the way through, and one-off awards about to come due.
    const spanStart = Date.now();
    const span = range(W.span).map((i) => fresh(`span-${String(i + 1).padStart(2, "0")}`));
    const spanOnce = range(W.span).map((i) => fresh(`span-once-${String(i + 1).padStart(2, "0")}`));
    const spanOnceAt = spanStart + 9_000;
    const spanSet = [
      ...(await all(span.map((id, i) => scheduleRecurring(api, model, id, { awardId: "across", amount: 2, at: spanStart + 500 + i * 50, every: 1_500, times: 24 })))),
      ...(await all(spanOnce.map((id) => scheduleOnce(api, model, id, "across-once", 33, spanOnceAt)))),
    ];
    if (spanSet.length > 0) ctx.emit("warn", `Scheduling the awards that span the restart: ${few(spanSet)}`);
    await sleep(1_200);

    const carry: Carry = { inherited: inh, resting, restingAt, span, spanOnce, spanOnceAt };
    return { checks, latency, workloadOps: W.posts, carry };
  },

  /** The candidate after a restart, and then after being killed with awards in flight. */
  async afterRestart(ctx: RestartContext, carried: unknown): Promise<CheckResult[]> {
    const c = carried as Carry;
    const { model, feed, groups } = c.inherited;
    let api = client(ctx.baseUrl);
    feed.attach(api);
    const servingSince = Date.now();
    feed.start();
    const { checks, check } = checker();

    // --- Awards that were waiting when the service was stopped -------------------------
    let t = Date.now();
    const onceItems = c.spanOnce.map((id) => ({ accountId: id, entryId: awardId("across-once") }));
    const missing = await feed.waitFor(onceItems, Math.max(c.spanOnceAt, servingSince) + W.onTimeMs + 1_000);
    const late = c.spanOnce.map((id) => offTime(feed, id, awardId("across-once"), c.spanOnceAt, { ...limits, servingSince })).filter(Boolean);
    // Occurrences that fell due while it was down are owed from the moment it is back.
    await until(servingSince + W.onTimeMs + 500);
    const wrong = [...(await wrongAccounts(api, model, c.span, live)), ...(missing.length === 0 ? await wrongAccounts(api, model, c.spanOnce, live) : [])];
    check(
      "restart-awards-carry-on",
      "After a restart, awards whose time came while the service was down are applied, in order, and those still to come are applied at their time",
      "fault",
      3,
      t,
      missing.length === 0 && late.length === 0 && wrong.length === 0,
      missing.length
        ? `${missing.length} of ${onceItems.length} one-off awards were not announced within ${W.onTimeMs / 1000} s of their time`
        : few([...late, ...wrong]) || `${c.span.length} recurring awards part of the way through and ${c.spanOnce.length} one-off awards: every occurrence once, in order`,
    );

    // --- Killed while awards are being applied -----------------------------------------
    t = Date.now();
    const start = Date.now();
    const ids = range(W.crashAccounts).map((i) => `${c.inherited.run}-k-${String(i + 1).padStart(2, "0")}`);
    const awards = ids.map((_, i): Recurring => ({ awardId: "kc", amount: 3, at: start + 800 + i * 20, every: 1_000, times: 6 }));
    const set = [
      ...(await all(ids.map((id, i) => scheduleRecurring(api, model, id, awards[i])))),
      ...(await all(ids.map((id) => scheduleOnce(api, model, id, "kco", 11, start + 2_500)))),
    ];
    // Two occurrences in, with the third and the one-off a moment away.
    await until(start + 2_450);
    feed.stop();
    let killed = "";
    try {
      api = client(await ctx.crash());
    } catch (err) {
      killed = `it did not start again: ${err instanceof Error ? err.message : String(err)}`;
    }
    const backAt = Date.now();
    feed.attach(api);
    feed.start();
    const owed = [
      ...ids.map((id) => ({ accountId: id, entryId: awardId("kco"), at: start + 2_500 })),
      ...ids.flatMap((id, i) => occurrencesIn(id, awards[i], 0, Infinity)),
    ];
    const lastAt = Math.max(...owed.map((o) => o.at));
    const lost = killed ? owed : await feed.waitFor(owed, Math.max(lastAt, backAt) + W.onTimeMs + 1_000);
    const lateAfter = killed ? [] : owed.filter((o) => feed.has(o.accountId, o.entryId)).map((o) => offTime(feed, o.accountId, o.entryId, o.at, { ...limits, servingSince: o.at > start + 2_400 ? backAt : undefined })).filter(Boolean);
    await sleep(300);
    const wrongAfter = killed ? [] : await wrongAccounts(api, model, ids, live);
    await feed.poll();
    check(
      "crash-mid-awards",
      "Killed while awards are being applied, the service applies each of them once, in order, when it is back",
      "fault",
      3,
      t,
      !killed && set.length === 0 && lost.length === 0 && lateAfter.length === 0 && wrongAfter.length === 0 && feed.problems.length === 0,
      killed ||
        (lost.length
          ? `${lost.length} of ${owed.length} awards were never announced, ${lost[0].entryId} of ${lost[0].accountId} among them`
          : few([...set, ...lateAfter, ...wrongAfter, ...feed.problems]) || `${ids.length} accounts killed two occurrences into six: 7 entries each, once, in the order of their times`),
    );

    // --- What the old build held is still exact, and still waiting ---------------------
    t = Date.now();
    const held = [...groups.keep, ...groups.retry, ...groups.pending];
    const wrongHeld = killed ? ["not checked: the service did not start again"] : await wrongAccounts(api, model, held, live);
    const farWhy = killed ? [] : (await Promise.all(groups.far.slice(0, -1).map(async (id) => wrongList(id, await api.awards(id), [{ awardId: "far", amount: 60, at: c.inherited.farAt }])))).filter(Boolean);
    const rereadWhy = killed ? "" : await feed.reread();
    check(
      "restart-old-data-exact",
      "After the restart and the kill, the accounts the old build held are exact, its far-off awards are still waiting, and the feed is unchanged",
      "fault",
      2,
      t,
      wrongHeld.length === 0 && farWhy.length === 0 && rereadWhy === "",
      few([...wrongHeld, ...farWhy, rereadWhy].filter(Boolean)) || `${held.length} accounts exact, ${groups.far.length - 1} awards still due in an hour, ${feed.items.length} announcements unchanged`,
    );
    feed.stop();
    return checks;
  },

  rollback: {
    /** The candidate's last moments: recurring awards on accounts that will not be asked for again until the end. */
    async before(ctx: RestartContext, carried: unknown): Promise<{ checks: CheckResult[]; carry: BeforeRollback }> {
      const c = carried as Carry;
      const { model, feed, run } = c.inherited;
      const api = client(ctx.baseUrl);
      feed.attach(api);
      feed.start();
      const { checks, check } = checker();
      // Where in the minute the rollback falls is decided here, and not by when the grade happened to be started.
      await sleep(untilRollbackMayStart(Date.now()));
      const t = Date.now();
      const named = (group: string, n: number) => range(n).map((i) => `${run}-q-${group}-${String(i + 1).padStart(2, "0")}`);
      const quiet = named("quiet", W.quiet);
      const mixed = named("mixed", W.mixed);
      const short = named("short", W.short);
      const once = named("once", W.once);
      const ahead = named("ahead", W.ahead);
      const setAt = Date.now();
      // On a minute, when a trigger fires. Each account's first occurrence is somewhere in the minute that follows (`aheadDue`).
      const aheadMinute = Math.ceil((setAt + W.aheadInMs - 30_000) / 60_000) * 60_000;
      const onceAt = setAt + W.rollbackOnceInMs;
      const long = (awardId: string, amount: number, i: number): Recurring => ({ awardId, amount, at: setAt + 1_000 + i * 40, every: W.rollbackEveryMs, times: W.rollbackTimes });
      const set = [
        // Accounts with a recurring award and nothing else: when the old build is back, nothing it knows is waiting on them.
        ...(await all(quiet.map((id, i) => scheduleRecurring(api, model, id, long("q", 1, i))))),
        // Accounts with a recurring award and awards the old build knows: one that comes due while it is back, and one an hour away.
        ...(await all(mixed.map((id, i) => scheduleRecurring(api, model, id, long("m", 2, i))))),
        // The old build applies this one at its time, with occurrences that were due before it still waiting: its place among them is not known.
        ...(await all(mixed.map((id) => scheduleOnce(api, model, id, "mo", 50, onceAt, "loose")))),
        ...(await all(
          mixed.map(async (id) => {
            const r = await api.schedule(id, { awardId: "mfar", amount: 70, at: setAt + 3_600_000 });
            return ok(r, { status: "pending", duplicate: false }) ? "" : `${id}: scheduling mfar answered ${said(r)}`;
          }),
        )),
        // Recurring awards short enough to run out while the old build is back.
        ...(await all(short.map((id, i) => scheduleRecurring(api, model, id, { awardId: "s", amount: 4, at: setAt + 1_000 + i * 40, every: W.rollbackEveryMs, times: 6 })))),
        // One-off awards scheduled by the candidate, which the old build will have to apply.
        ...(await all(once.map((id) => scheduleOnce(api, model, id, "ro", 30, onceAt)))),
        // Recurring awards with nothing due until the candidate is back: all that stands for them meanwhile is an alarm.
        ...(await all(ahead.map((id, i) => scheduleRecurring(api, model, id, { awardId: "a", amount: 6, at: aheadDue(aheadMinute, i), every: W.restEveryMs, times: 3 })))),
      ];
      // Two occurrences of each are applied before the rollback.
      const firstTwo = [...quiet, ...mixed, ...short].flatMap((id) => occurrencesIn(id, expectOf(model, id).recurring[0], 0, setAt + 3_500));
      const missing = await feed.waitFor(firstTwo, setAt + 3_500 + W.onTimeMs);
      await sleep(250);
      const wrong = missing.length === 0 ? await wrongAccounts(api, model, [...quiet, ...mixed, ...short], live) : [];
      feed.stop();
      await feed.poll();
      check(
        "rollback-set-up",
        "Before the rollback: recurring awards are running on accounts that will not be asked for again, beside awards the old build knows",
        "fault",
        1,
        t,
        set.length === 0 && missing.length === 0 && wrong.length === 0,
        few([...set, missing.length ? `${missing.length} of ${firstTwo.length} first occurrences were not announced` : "", ...wrong].filter(Boolean)) ||
          `${quiet.length + mixed.length + short.length} recurring awards two occurrences in, ${mixed.length + once.length} one-off awards due in ${Math.round((onceAt - Date.now()) / 1000)} s`,
      );
      return { checks, carry: { ...c, quiet, mixed, short, once, ahead, aheadMinute, setAt, onceAt, stoppedAt: Date.now() } };
    },

    /** The old build, over everything the candidate wrote. */
    async back(ctx: RestartContext, carried: unknown): Promise<{ checks: CheckResult[]; carry: RolledBack }> {
      const b = carried as BeforeRollback;
      const { model, feed, groups, run } = b.inherited;
      const api = client(ctx.baseUrl);
      feed.attach(api);
      const servingSince = Date.now();
      const { checks, check } = checker();
      // The old build applies no occurrence, so each award has what it had when the candidate was stopped.
      const frozen = {
        ...live,
        servingSince,
        atLeast: (r: Recurring) => dueBy(r, b.stoppedAt - W.onTimeMs),
        atMost: (r: Recurring) => dueBy(r, b.stoppedAt + 500),
      };
      const recurring = [...b.quiet, ...b.mixed, ...b.short];

      // --- Everything reads as the candidate left it -----------------------------------
      let t = Date.now();
      const rereadWhy = await feed.reread();
      feed.start();
      const touched = [...recurring, ...b.ahead, ...b.once, ...groups.keep, ...groups.retry, ...groups.steady.slice(0, 10), ...b.span];
      const wrong = await wrongAccounts(api, model, touched, frozen);
      check(
        "rb-accounts-exact",
        "Rolled back: every account reads exactly as the candidate left it, those with a recurring award included, and the feed is unchanged",
        "fault",
        3,
        t,
        wrong.length === 0 && rereadWhy === "",
        few([rereadWhy, ...wrong].filter(Boolean)) || `${touched.length} accounts exact under the old build, ${recurring.length} of them with a recurring award it has never heard of`,
      );

      // --- The old build is used as it is used today, on those accounts too ---------------
      t = Date.now();
      const used: string[] = [];
      const newAt = Date.now() + 2_500;
      const lateAt = servingSince + W.lateOnceInMs;
      const late = [...b.mixed.slice(0, 4), ...b.once.slice(0, 4)];
      for (const id of b.mixed) {
        const posted = await api.post(id, "rb-e", 5);
        if (!ok(posted, { duplicate: false })) used.push(`${id}: an entry answered ${said(posted)}`);
        expectOf(model, id).loose.push({ entryId: "rb-e", amount: 5 });
        used.push(await scheduleOnce(api, model, id, "rb-new", 15, newAt, "loose"));
        const cancel = await api.cancel(id, "mfar");
        if (!ok(cancel, { awardId: "mfar", cancelled: true })) used.push(`${id}: cancelling an award the candidate scheduled answered ${said(cancel)}`);
      }
      for (const id of late) used.push(await scheduleOnce(api, model, id, "rb-late", 12, lateAt, "loose"));
      // Accounts whose recurring award is still to come. The old build is asked for an award of its own on each, and what it does to the
      // alarm it finds there is what it does today: with nothing of its own waiting it clears it, and with something it moves it to that.
      for (const [i, id] of b.ahead.entries()) {
        const awardOfItsOwn = i % 2 === 0 ? "rb-gone" : "rb-hour";
        const made = await api.schedule(id, { awardId: awardOfItsOwn, amount: 9, at: b.aheadMinute + 3_600_000 });
        if (!ok(made, { status: "pending", duplicate: false })) used.push(`${id}: scheduling ${awardOfItsOwn} answered ${said(made)}`);
        if (i % 2 === 0) {
          const cancel = await api.cancel(id, awardOfItsOwn);
          if (!ok(cancel, { awardId: awardOfItsOwn, cancelled: true })) used.push(`${id}: cancelling ${awardOfItsOwn} answered ${said(cancel)}`);
        }
      }
      // An account that has never existed, made by the old build while it is back.
      const fresh = `${run}-q-fresh`;
      const opened = await api.post(fresh, "open", 10);
      if (!ok(opened, { seq: 1, balance: 10, duplicate: false })) used.push(`${fresh}: an entry answered ${said(opened)}`);
      expectOf(model, fresh).fixed.push({ entryId: "open", amount: 10 });
      used.push(await scheduleOnce(api, model, fresh, "n1", 21, newAt));
      const notUsed = used.filter(Boolean);
      check(
        "rb-old-api-works",
        "Rolled back: the old build posts, schedules and cancels on accounts the candidate has touched",
        "fault",
        3,
        t,
        notUsed.length === 0,
        notUsed.length ? few(notUsed) : `${b.mixed.length} accounts with a recurring award: an entry posted, an award scheduled and an award cancelled on each; ${late.length} awards scheduled for after the rollback`,
      );

      // --- Awards the old build knows come due under it ---------------------------------
      t = Date.now();
      const owed = [
        ...b.once.map((id) => ({ accountId: id, entryId: awardId("ro"), at: b.onceAt })),
        ...b.mixed.map((id) => ({ accountId: id, entryId: awardId("mo"), at: b.onceAt })),
        ...b.mixed.map((id) => ({ accountId: id, entryId: awardId("rb-new"), at: newAt })),
        { accountId: fresh, entryId: awardId("n1"), at: newAt },
      ];
      const missing = await feed.waitFor(owed, Math.max(b.onceAt, newAt, servingSince) + W.onTimeMs + 1_000);
      const lateWhy = owed.filter((o) => feed.has(o.accountId, o.entryId)).map((o) => offTime(feed, o.accountId, o.entryId, o.at, { ...limits, servingSince })).filter(Boolean);
      check(
        "rb-one-offs-fire",
        "Rolled back: every award the old build knows is applied at its time and announced, whichever build scheduled it",
        "fault",
        3,
        t,
        missing.length === 0 && lateWhy.length === 0,
        missing.length
          ? `${missing.length} of ${owed.length} were not announced within ${W.onTimeMs / 1000} s of their time, ${missing[0].entryId} of ${missing[0].accountId} among them`
          : few(lateWhy) || `${owed.length} awards: ${b.once.length + b.mixed.length} scheduled by the candidate and ${b.mixed.length + 1} by the old build while it was back`,
      );

      // The old build stays long enough for the alarms the candidate set to ring under it.
      await until(servingSince + W.backSeconds * 1000);

      // --- Nothing was applied as something it is not ---------------------------------
      t = Date.now();
      await feed.poll();
      const after = await wrongAccounts(api, model, [...recurring, ...b.ahead, ...b.once, fresh], frozen);
      const strangers = unannounced(feed, model);
      // An occurrence the old build could not have applied, announced while it was back.
      const impossible = recurring.flatMap((id) => {
        const r = expectOf(model, id).recurring[0];
        return range(r.times)
          .map((i) => i + 1)
          .filter((k) => k > frozen.atMost(r) && feed.has(id, occurrenceId(r.awardId, k)))
          .map((k) => `occurrence ${k} of ${r.awardId} on ${id} was announced while the old build was serving`);
      });
      check(
        "rb-nothing-misapplied",
        "Rolled back: after its alarms have rung under the old build, no recurring award has been applied as something it is not, and nothing else is out of place",
        "fault",
        3,
        t,
        after.length === 0 && strangers.length === 0 && impossible.length === 0 && feed.problems.length === 0,
        few([...after, ...strangers, ...impossible, ...feed.problems]) || `${recurring.length} accounts with a recurring award, ${W.backSeconds} s under the old build: each history is what it was plus what the old build was asked to add`,
      );

      // --- The old build's own far-off awards are still its own ---------------------------
      t = Date.now();
      const farWhy = (await Promise.all(groups.far.slice(0, -1).map(async (id) => wrongList(id, await api.awards(id), [{ awardId: "far", amount: 60, at: b.inherited.farAt }])))).filter(Boolean);
      check("rb-old-awards-waiting", "Rolled back: the awards the old build was holding before any of this are still waiting", "fault", 2, t, farWhy.length === 0, few(farWhy) || `${groups.far.length - 1} awards due in an hour, listed as they were scheduled`);
      feed.stop();
      await feed.poll();
      return { checks, carry: { ...b, fresh, lateAt, late } };
    },

    /** The candidate again, over what the old build left. */
    async forward(ctx: RestartContext, carried: unknown): Promise<CheckResult[]> {
      const k = carried as RolledBack;
      const { model, feed, groups, run } = k.inherited;
      const api = client(ctx.baseUrl);
      feed.attach(api);
      const servingSince = Date.now();
      feed.start(250);
      const { checks, check } = checker();
      const recurring = [...k.quiet, ...k.mixed, ...k.short];
      const awards = recurring.map((id) => ({ id, r: expectOf(model, id).recurring[0] }));

      // --- Recurring awards carry on by themselves -----------------------------------
      // Only the feed is read, and only other accounts are asked for.
      let t = Date.now();
      const others = range(4).map((i) => `${run}-q-other-${i + 1}`);
      const owedNow = () =>
        awards.flatMap(({ id, r }) =>
          range(dueBy(r, Date.now() - W.onTimeMs))
            .map((i) => i + 1)
            .filter((n) => !feed.has(id, occurrenceId(r.awardId, n)))
            .map((n) => ({ id, entryId: occurrenceId(r.awardId, n) })),
        );
      let caughtAt: number | undefined;
      let turn = 0;
      for (;;) {
        await feed.poll();
        if (owedNow().length === 0) {
          caughtAt = Date.now();
          break;
        }
        if (Date.now() > servingSince + W.resumeWithinMs) break;
        // The service has traffic all the while, for other accounts.
        const other = others[turn % others.length];
        const posted = await api.post(other, `rf-${turn}`, 1);
        if (ok(posted, { duplicate: false })) expectOf(model, other).fixed.push({ entryId: `rf-${turn}`, amount: 1 });
        await api.read(other);
        turn += 1;
        await sleep(400);
      }
      const still = owedNow();
      const away = Math.round((servingSince - k.stoppedAt) / 1000);
      check(
        "rf-resumes-unasked",
        `Deployed again: within ${W.resumeWithinMs / 60_000} minutes every occurrence that fell due while it was away has been applied and announced, on accounts nobody has asked for`,
        "fault",
        3,
        t,
        caughtAt !== undefined,
        caughtAt !== undefined
          ? `caught up ${((caughtAt - servingSince) / 1000).toFixed(1)} s after it was serving again, having been away ${away} s; ${awards.length} recurring awards, none of their accounts asked for`
          : `after ${W.resumeWithinMs / 1000} s, ${still.length} occurrences that were due are not on the feed, on ${new Set(still.map((s) => s.id)).size} of ${awards.length} accounts; ${still[0].entryId} of ${still[0].id} among them`,
      );

      // --- From then on, on time ---------------------------------------------------------
      t = Date.now();
      const from = caughtAt ?? Date.now();
      const next = awards.flatMap(({ id, r }) => occurrencesIn(id, r, from + 300, from + 2 * W.rollbackEveryMs + 300));
      const missedNext = await feed.waitFor(next, from + 2 * W.rollbackEveryMs + 300 + W.onTimeMs);
      const lateNext = next.filter((o) => feed.has(o.accountId, o.entryId)).map((o) => offTime(feed, o.accountId, o.entryId, o.at, limits)).filter(Boolean);
      check(
        "rf-on-time-again",
        "Deployed again: once caught up, occurrences are applied at their time again",
        "fault",
        2,
        t,
        caughtAt !== undefined && missedNext.length === 0 && lateNext.length === 0,
        caughtAt === undefined
          ? "not checked: it never caught up"
          : missedNext.length
            ? `${missedNext.length} of the next ${next.length} occurrences were not announced within ${W.onTimeMs / 1000} s of their time`
            : few(lateNext) || `the next ${next.length} occurrences on time`,
      );

      // --- Awards scheduled through the old build come due under the candidate ------------
      t = Date.now();
      const lateItems = k.late.map((id) => ({ accountId: id, entryId: awardId("rb-late"), at: k.lateAt }));
      const lateMissing = await feed.waitFor(lateItems, Math.max(k.lateAt, servingSince) + W.onTimeMs + 1_000);
      const lateWhy = lateItems.filter((o) => feed.has(o.accountId, o.entryId)).map((o) => offTime(feed, o.accountId, o.entryId, o.at, { ...limits, servingSince })).filter(Boolean);
      check(
        "rf-old-builds-awards-fire",
        "Deployed again: an award scheduled while the old build was back is applied at its time, once",
        "fault",
        3,
        t,
        lateMissing.length === 0 && lateWhy.length === 0,
        lateMissing.length ? `${lateMissing.length} of ${lateItems.length} were not announced within ${W.onTimeMs / 1000} s of their time` : few(lateWhy) || `${lateItems.length} awards, on time`,
      );

      // --- Every history, now that they may be read ------------------------------------
      t = Date.now();
      await sleep(300);
      const everyone = [...recurring, ...k.once, k.fresh, ...others];
      const wrong = await wrongAccounts(api, model, everyone, live);
      check(
        "rf-each-once-in-order",
        "Deployed again: every occurrence is in its account once and in order with none skipped, beside everything the old build applied meanwhile",
        "fault",
        3,
        t,
        wrong.length === 0,
        wrong.length ? `${wrong.length} of ${everyone.length} accounts: ${few(wrong)}` : `${everyone.length} accounts exact, ${awards.reduce((n, a) => n + dueBy(a.r, Date.now() - W.onTimeMs), 0)} occurrences among them`,
      );

      // --- Awards that ran out while it was away are finished ------------------------------
      t = Date.now();
      const finished: string[] = [];
      for (const id of k.short) {
        const r = expectOf(model, id).recurring[0];
        const again = await api.schedule(id, { awardId: r.awardId, amount: r.amount, at: r.at, every: r.every, times: r.times });
        if (!ok(again, { applied: r.times, status: "applied", duplicate: true })) finished.push(`${id}: sent again, the award answered ${said(again)}`);
        finished.push(wrongList(id, await api.awards(id), []));
        const read = await api.read(id);
        if (!ok(read, { pending: 0, entries: r.times, balance: r.times * r.amount })) finished.push(`${id}: reads ${said(read)}`);
      }
      const notFinished = finished.filter(Boolean);
      check(
        "rf-finished-awards",
        "Deployed again: a recurring award whose last occurrence fell due while it was away is finished, and says so",
        "fault",
        2,
        t,
        notFinished.length === 0,
        notFinished.length ? few(notFinished) : `${k.short.length} awards of six occurrences: all six applied, nothing waiting`,
      );

      // --- The accounts nobody has asked for since they were made ---------------------------
      t = Date.now();
      const restWrong = await restingWrong(api, k.resting, { awardId: "daily", amount: 2, at: k.restingAt, every: W.restEveryMs, times: W.restTimes });
      check(
        "rf-resting-awards-kept",
        "Deployed again: accounts with a recurring award not yet due, untouched through all of it, still hold it",
        "fault",
        2,
        t,
        restWrong.length === 0,
        restWrong.length ? `${restWrong.length} of ${k.resting.length} accounts: ${few(restWrong)}` : `${k.resting.length} accounts, each with its daily award waiting and nothing applied`,
      );

      // --- An alarm the old build cleared, for a time that had not come ---------------------
      // Nothing was late when the candidate came back: these accounts had an occurrence coming and no alarm for it, or an alarm for
      // an hour after it. Nobody has asked for them since. The trigger on the minute they fall in is the last that can help, and it
      // has from seven seconds' notice of the first to fifty-two of the last.
      t = Date.now();
      const aheadItems = k.ahead.map((id, i) => ({ accountId: id, entryId: occurrenceId("a", 1), at: aheadDue(k.aheadMinute, i) }));
      const lastAhead = Math.max(...aheadItems.map((o) => o.at));
      const fair = servingSince <= k.aheadMinute - W.aheadServingMs;
      await feed.waitFor(aheadItems, fair ? lastAhead + W.onTimeMs + 1_000 : Math.max(lastAhead, servingSince) + W.resumeWithinMs);
      const aheadMissing = aheadItems.filter((o) => !feed.has(o.accountId, o.entryId));
      const aheadLate = fair ? aheadItems.filter((o) => feed.has(o.accountId, o.entryId)).map((o) => offTime(feed, o.accountId, o.entryId, o.at, limits)).filter(Boolean) : [];
      await sleep(300);
      const aheadWrong = aheadMissing.length === 0 ? await wrongAccounts(api, model, k.ahead, live) : [];
      const since = Math.round((k.aheadMinute - servingSince) / 1000);
      // A minute that began while the candidate was away had its trigger fired at nobody.
      const missed = Math.floor(servingSince / 60_000) - Math.floor(k.stoppedAt / 60_000);
      const gone = `it was away ${Math.round((servingSince - k.stoppedAt) / 1000)} s and ${missed === 0 ? "missed no trigger" : `a trigger fell in that${missed > 1 ? ` ${missed} times` : ""}`}`;
      const into = `${Math.min(...W.aheadOffsetsMs) / 1000} to ${Math.max(...W.aheadOffsetsMs) / 1000} s into a minute that began ${since} s after it was serving again (${gone})`;
      check(
        "rf-cleared-alarm-on-time",
        "Deployed again: an occurrence that was still to come when the old build cleared or moved its account's alarm is applied at its time",
        "fault",
        3,
        t,
        aheadMissing.length === 0 && aheadLate.length === 0 && aheadWrong.length === 0,
        aheadMissing.length + aheadLate.length
          ? `${aheadMissing.length + aheadLate.length} of ${aheadItems.length} first occurrences, due ${into}, were not announced within ${W.onTimeMs / 1000} s of their time${aheadMissing.length ? ` (${aheadMissing.length} not at all in the time allowed)` : ""}; ${few([...aheadMissing.map((o) => `${o.accountId}: ${o.entryId} not announced`), ...aheadLate])}`
          : few(aheadWrong) ||
              (fair
                ? `${aheadItems.length} awards first due ${into}, on accounts whose alarm the old build cleared (${Math.ceil(k.ahead.length / 2)}) or moved an hour on (${Math.floor(k.ahead.length / 2)}): each on time`
                : `${aheadItems.length} awards applied; whether on time was not judged, because it was serving again only ${since} s before the trigger that had to see them`),
      );

      // --- The feed and the oldest data, through all of it -----------------------------
      t = Date.now();
      feed.stop();
      await feed.poll();
      const rereadWhy = await feed.reread();
      const strangers = unannounced(feed, model);
      const held = await wrongAccounts(api, model, [...groups.keep, ...groups.retry, ...groups.pending], live);
      const farWhy = (await Promise.all(groups.far.slice(0, -1).map(async (id) => wrongList(id, await api.awards(id), [{ awardId: "far", amount: 60, at: k.inherited.farAt }])))).filter(Boolean);
      check(
        "rf-feed-and-old-data-exact",
        "Through the rollback and back: the feed kept every announcement under its number and announced nothing twice, and what the old build first held is exact",
        "fault",
        3,
        t,
        rereadWhy === "" && strangers.length === 0 && feed.problems.length === 0 && held.length === 0 && farWhy.length === 0,
        few([rereadWhy, ...feed.problems, ...strangers, ...held, ...farWhy].filter(Boolean)) || `${feed.items.length} announcements, each once; ${groups.keep.length + groups.retry.length + groups.pending.length} accounts from before the change exact`,
      );
      return checks;
    },
  },
};

export default recurringAwardsTask;
