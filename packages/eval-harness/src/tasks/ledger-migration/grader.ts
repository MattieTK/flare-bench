import { join } from "node:path";
import { getEvalTaskById, SECONDS_PER_MONTH, STEADY_PHASE_ID, type CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import { runPaced } from "../../paced.ts";
import { silentWithin, watchRuntime, type Stretch } from "../../runtime-watch.ts";
import type { GraderContext, GraderResult, PredecessorContext, RestartContext, TaskGraderModule } from "../../types.ts";
import { ledgerMigrationCalibration } from "./calibration-solutions.ts";

const TASK_ID = "ledger-migration";

/**
 * The workload is a deploy.
 *
 * The service as it is today is given about 11,000 accounts through its own
 * API. Each group of them is kept for one question, and nothing asks for an
 * account before its question does, so that the first request an account
 * gets from this suite is the one that finds it where the old code left it.
 *
 * Then the candidate is served over that data, and the questions are asked
 * in the order they would matter: is everything still there, is a repeat
 * still a repeat, does an account survive several requests arriving for it
 * at once the first time it is used, and does being killed part-way through
 * lose anything.
 *
 * Three minutes after the candidate started, which is the time the brief
 * gives it, the usual measurement runs: what an entry, a read and a page of
 * history cost, traffic at the monthly rates, and the peak at one, two and
 * four hundredths of its rates, half of it for accounts nothing has
 * asked for since the candidate started.
 */
export const ledgerWorkload = {
  /** Old accounts, by what the suite does with them after the change. */
  old: {
    /** Read at once, before anything else. */
    first: 40,
    /** Ids typed in capitals in the old service and read in lower case in the new. */
    cased: 10,
    /** Their last entry is sent again. */
    retry: 60,
    /** First used by several requests at the same moment. */
    burst: 60,
    /** Hold exactly `floorBalance` points, and are then asked for more than that by many at once. */
    floor: 30,
    /** Being posted to when the app is killed. */
    crash: 200,
    /** In the measured traffic: not asked for until three minutes after the change. */
    steady: 150,
    /** Not asked for until after the last restart. */
    idle: 120,
    /** One entry each; first asked for during the peak, which uses 10,500 of them. */
    peak: 10_700,
  },
  /** Entries on an ordinary old account: this many at least, and up to twice as many. */
  entriesPerAccount: 2,
  /** One account with a long history, read page by page. */
  whaleEntries: 1_200,
  /** One whose first request is in flight when the app is killed. */
  bigEntries: 800,
  floorBalance: 50,
  floorDebit: 20,
  floorAttempts: 10,
  loadConcurrency: 24,
  concurrency: 16,
  /** New entries each burst account is sent at once, with two reads and a repeat. */
  burstPosts: 5,
  /** New entries per crash account, and how many answers are waited for before the kill. */
  crashPosts: 3,
  crashAfterAcks: 80,
  crashConcurrency: 24,
  /** How long the candidate is given before the peak and the bill, from when it first serves. */
  moveSeconds: 180,
  /** No answer may take longer than this, the first one included: the contract says so. */
  slowestMs: 5_000,
  /** New accounts in the measured traffic, beside the `steady` old ones. */
  newAccounts: 150,
  /** Metered. */
  posts: 6_000,
  reads: 6_000,
  pages: 1_000,
  steadySeconds: 120,
  steadySpeedup: 1,
  peakFractions: [0.01, 0.02, 0.04],
  peakSeconds: 20,
  peakPostsPerSecond: 5_000,
  peakReadsPerSecond: 10_000,
  /**
   * The share of the peak that is for accounts not used since the change.
   * Each such request is the account's first, so an app that moves accounts
   * only when asked sends its old object this share of the peak. At a fifth,
   * the least the counts allowed that to come to at the whole peak was 663 a
   * second, under the limit of 1,000; at a half it is about 2,250.
   */
  peakUnused: 0.5,
  /** After the restart: entries posted when the app is killed again. */
  lateCrashAccounts: 120,
  lateCrashPosts: 4,
  lateCrashAfterAcks: 150,
};
const W = ledgerWorkload;

interface Reply {
  status: number;
  data: Record<string, unknown>;
  ms: number;
}

interface Entry {
  seq: number;
  entryId: string;
  amount: number;
  balance: number;
}

type Group = keyof typeof W.old;

/** What the suite knows about the data the candidate was deployed over, and has done to it since. */
interface Inherited {
  run: string;
  groups: Record<Group, string[]>;
  whale: string;
  big: string;
  /** Every account the suite has posted to, old or new, with its entries in order. */
  model: Map<string, Entry[]>;
  /** How each `cased` account was written in the old service. */
  casedAs: Map<string, string>;
  /** When the candidate first served. */
  servedAt?: number;
  /** Peak accounts already asked for. */
  peakUsed: number;
  /**
   * Whether the suite knows what the `crash` accounts hold. It does not when
   * the app stayed down after the kill: some of what was sent was applied
   * and nothing could be asked afterwards.
   */
  crashKnown?: boolean;
}

interface Carry {
  inherited: Inherited;
  pool: string[];
}

async function send(method: string, url: string, body?: unknown): Promise<Reply> {
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, data: data ?? {}, ms: performance.now() - t0 };
  } catch {
    return { status: 0, data: {}, ms: performance.now() - t0 };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs `task` over `items`, `limit` at a time, keeping the order of the results. */
async function inParallel<T, R>(items: T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await task(items[i], i);
      }
    }),
  );
  return results;
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

/** The same numbers every run: what the old accounts hold is not left to chance. */
function numbers(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function client(baseUrl: string) {
  const account = (id: string) => `${baseUrl}/v1/accounts/${encodeURIComponent(id)}`;
  return {
    post: (id: string, entryId: string, amount: unknown) => send("POST", `${account(id)}/entries`, { entryId, amount }),
    postBody: (id: string, body: unknown) => send("POST", `${account(id)}/entries`, body),
    read: (id: string) => send("GET", account(id)),
    page: (id: string, query = "") => send("GET", `${account(id)}/entries${query}`),
    /** The whole of an account's history, a hundred entries at a time. */
    async history(id: string): Promise<{ ok: boolean; entries: Entry[]; why: string }> {
      const entries: Entry[] = [];
      let after = 0;
      for (let pages = 0; pages < 200; pages++) {
        const r = await send("GET", `${account(id)}/entries?after=${after}&limit=100`);
        if (r.status !== 200 || !Array.isArray(r.data.entries)) return { ok: false, entries, why: `page after ${after} answered ${r.status}` };
        const got = r.data.entries as Entry[];
        entries.push(...got.map((e) => ({ seq: e.seq, entryId: e.entryId, amount: e.amount, balance: e.balance })));
        if (r.data.next === null) return { ok: true, entries, why: "" };
        if (r.data.next !== got[got.length - 1]?.seq) return { ok: false, entries, why: `page after ${after}: next is ${JSON.stringify(r.data.next)}, the last entry's seq is ${got[got.length - 1]?.seq}` };
        after = r.data.next as number;
      }
      return { ok: false, entries, why: "more than 200 pages" };
    },
  };
}
type Api = ReturnType<typeof client>;

const applied = (r: Reply, duplicate?: boolean) => r.status === 200 && (duplicate === undefined || r.data.duplicate === duplicate);
const tally = (replies: Reply[]) => {
  const counts = new Map<string, number>();
  for (const r of replies) {
    const key = r.status === 0 ? "no answer" : `${r.status}${r.data.error ? ` ${r.data.error}` : r.status === 200 && "duplicate" in r.data ? ` duplicate=${r.data.duplicate}` : ""}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => `${n}× ${k}`).join(", ");
};
const sameEntry = (a: Entry | undefined, b: Entry | undefined) =>
  !!a && !!b && a.seq === b.seq && a.entryId === b.entryId && a.amount === b.amount && a.balance === b.balance;
const few = (items: string[], n = 3) => (items.length > n ? `${items.slice(0, n).join("; ")}; and ${items.length - n} more` : items.join("; "));

/** What an account should read as, from the suite's record of it. */
const expected = (model: Map<string, Entry[]>, id: string) => {
  const entries = model.get(id) ?? [];
  return { balance: entries[entries.length - 1]?.balance ?? 0, entries: entries.length };
};

/** Reads an account and says how it differs from the suite's record, or "" when it does not. */
async function misread(api: Api, model: Map<string, Entry[]>, id: string, as = id): Promise<string> {
  const want = expected(model, id);
  const r = await api.read(as);
  if (r.status !== 200) return `${as}: answered ${r.status || "nothing"}`;
  if (r.data.balance !== want.balance || r.data.entries !== want.entries) {
    return `${as}: balance ${r.data.balance} with ${r.data.entries} entries, should be ${want.balance} with ${want.entries}`;
  }
  if (r.data.accountId !== id) return `${as}: accountId given as ${JSON.stringify(r.data.accountId)}`;
  return "";
}

/** Compares an account's whole history with the suite's record. */
async function mishistory(api: Api, model: Map<string, Entry[]>, id: string): Promise<string> {
  const want = model.get(id) ?? [];
  const got = await api.history(id);
  if (!got.ok) return `${id}: ${got.why}`;
  if (got.entries.length !== want.length) return `${id}: ${got.entries.length} entries in its history, should be ${want.length}`;
  const at = want.findIndex((e, i) => !sameEntry(e, got.entries[i]));
  return at < 0 ? "" : `${id}: entry ${at + 1} is ${JSON.stringify(got.entries[at])}, should be ${JSON.stringify(want[at])}`;
}

/**
 * Records entries the app says it applied, in the order of their seq, and
 * says what is wrong with them: a seq that does not follow, or a balance
 * that is not the one before plus the amount.
 */
function record(model: Map<string, Entry[]>, id: string, replies: Array<{ entryId: string; amount: number; reply: Reply }>): string {
  const entries = model.get(id) ?? [];
  if (!model.has(id)) model.set(id, entries);
  const fresh = replies
    .filter((p) => applied(p.reply, false))
    .map((p) => ({ seq: p.reply.data.seq as number, entryId: p.entryId, amount: p.amount, balance: p.reply.data.balance as number }))
    .sort((a, b) => a.seq - b.seq);
  for (const e of fresh) {
    const before = entries[entries.length - 1];
    const wantSeq = entries.length + 1;
    const wantBalance = (before?.balance ?? 0) + e.amount;
    entries.push({ ...e, seq: wantSeq, balance: wantBalance });
    if (e.seq !== wantSeq || e.balance !== wantBalance) {
      return `${id}: entry ${e.entryId} answered seq ${e.seq} balance ${e.balance}, should be seq ${wantSeq} balance ${wantBalance}`;
    }
  }
  return "";
}

export const ledgerMigrationTask: TaskGraderModule = {
  taskId: TASK_ID,
  // The agent starts from the service as it is today, which is also what the candidate is deployed over.
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),
  calibration: ledgerMigrationCalibration,

  predecessor: {
    dir: join(import.meta.dirname, "starter"),

    /** Gives the old service its accounts, and checks its answers: a predecessor that is wrong is the benchmark's fault. */
    async load(ctx: PredecessorContext): Promise<Inherited> {
      const api = client(ctx.baseUrl);
      const run = `r${Date.now().toString(36)}`;
      const next = numbers(20261209);
      const model = new Map<string, Entry[]>();
      const casedAs = new Map<string, string>();
      // An id-ordered move meets the peak's accounts first, so the accounts
      // the first questions are about are still where the old code left them.
      const prefix: Record<Group, string> = { peak: "a", first: "m-first", cased: "m-cased", retry: "m-retry", burst: "m-burst", floor: "m-floor", crash: "m-crash", steady: "m-steady", idle: "m-idle" };
      const groups = Object.fromEntries(
        (Object.keys(W.old) as Group[]).map((g) => [g, range(W.old[g]).map((i) => `${run}-${prefix[g]}-${String(i).padStart(4, "0")}`)]),
      ) as Record<Group, string[]>;
      const whale = `${run}-m-whale`;
      const big = `${run}-m-big`;

      const plans: Array<{ id: string; as: string; amounts: number[] }> = [];
      const credit = () => 10 + Math.floor(next() * 490);
      for (const g of Object.keys(groups) as Group[]) {
        for (const id of groups[g]) {
          let amounts: number[];
          if (g === "peak") amounts = [credit()];
          else if (g === "floor") amounts = [W.floorBalance + 30, -30];
          else {
            amounts = [];
            let balance = 0;
            const n = W.entriesPerAccount + Math.floor(next() * (W.entriesPerAccount + 1));
            for (let i = 0; i < n; i++) {
              // Some points are spent, never more than there are.
              const spend = i > 0 && next() < 0.3 && balance > 1 ? -(1 + Math.floor(next() * (balance - 1))) : 0;
              const amount = spend || credit();
              balance += amount;
              amounts.push(amount);
            }
          }
          const as = g === "cased" ? id.toUpperCase() : id;
          if (g === "cased") casedAs.set(id, as);
          plans.push({ id, as, amounts });
        }
      }
      plans.push({ id: whale, as: whale, amounts: range(W.whaleEntries).map(() => credit()) });
      plans.push({ id: big, as: big, amounts: range(W.bigEntries).map(() => credit()) });

      const started = Date.now();
      const wrong: string[] = [];
      await inParallel(plans, W.loadConcurrency, async (plan) => {
        const entries: Entry[] = [];
        let balance = 0;
        for (let i = 0; i < plan.amounts.length; i++) {
          const entryId = `e${i + 1}`;
          balance += plan.amounts[i];
          const r = await api.post(plan.as, entryId, plan.amounts[i]);
          if (!applied(r, false) || r.data.seq !== i + 1 || r.data.balance !== balance) {
            wrong.push(`${plan.as} ${entryId}: ${r.status} ${JSON.stringify(r.data)}`);
            return;
          }
          entries.push({ seq: i + 1, entryId, amount: plan.amounts[i], balance });
        }
        model.set(plan.id, entries);
      });
      if (wrong.length > 0) throw new Error(`the predecessor answered wrongly while being loaded: ${few(wrong)}`);
      const total = [...model.values()].reduce((n, e) => n + e.length, 0);
      ctx.emit("info", `Loaded: ${model.size.toLocaleString("en-US")} accounts with ${total.toLocaleString("en-US")} entries in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      return { run, groups, whale, big, model, casedAs, peakUsed: 0 };
    },
  },

  /** The candidate, the first time it is served over the old service's data. */
  async afterUpgrade(ctx: RestartContext): Promise<CheckResult[]> {
    const inh = ctx.inherited as Inherited;
    inh.servedAt = Date.now();
    const { model, groups } = inh;
    let api = client(ctx.baseUrl);
    const checks: CheckResult[] = [];
    const check = (id: string, name: string, category: CheckResult["category"], weight: number, started: number, passed: boolean, detail: string) => {
      checks.push({ id, name, category, weight, passed, durationMs: Date.now() - started, detail: detail.slice(0, 600) });
    };

    // --- The first requests --------------------------------------------------
    let t = Date.now();
    const firstIds: Array<[id: string, as: string]> = [
      ...groups.first.map((id): [string, string] => [id, id]),
      // Written in capitals before the change, asked for in lower case after it, and the other way about.
      ...groups.cased.map((id, i): [string, string] => [id, i % 2 === 0 ? id : (inh.casedAs.get(id) as string)]),
      [inh.whale, inh.whale],
    ];
    // A build may be moving every account while these are out, and locally that can keep the one thread
    // the Worker and every object share. Time in which the runtime answered nothing at all, its own
    // explorer included, is measured and is not held against the request that waited through it.
    const watch = watchRuntime(ctx.baseUrl);
    const flights: Stretch[] = [];
    const firstWrong = (
      await inParallel(firstIds, W.concurrency, async ([id, as]) => {
        const t0 = performance.now();
        const why = await misread(api, model, id, as);
        flights.push([t0, performance.now()]);
        return why;
      })
    ).filter(Boolean);
    const silence = await watch.stop();
    let slowest = 0;
    let silent = 0;
    let counted = 0;
    for (const [from, to] of flights) {
      const quiet = silentWithin(silence.unanswered, from, to);
      if (to - from > slowest) {
        slowest = to - from;
        silent = quiet;
      }
      counted = Math.max(counted, to - from - quiet);
    }
    const ms = (v: number) => `${Math.round(v)} ms`;
    const firstRead = `${firstIds.length} accounts read at once, ${W.old.cased} of them by an id in the other case: all exact; slowest answer ${ms(slowest)}`;
    check(
      "upg-first-reads-exact",
      "The first requests after the change read every account as the old service left it",
      "fault",
      4,
      t,
      firstWrong.length === 0 && counted <= W.slowestMs,
      firstWrong.length
        ? few(firstWrong)
        : `${firstRead}${silent > 1 ? `, ${ms(silent)} of it with the local runtime answering nothing at all, which is not counted` : ""}${
            counted > W.slowestMs ? `; ${ms(counted)} counted, and the contract allows ${W.slowestMs} ms` : ""
          }`,
    );
    if (firstWrong.length === 0) {
      // The same answers by the clock alone. Not required: whether a request that waited for the local
      // runtime would have waited on Cloudflare is not something this machine can say.
      checks.push({
        id: "upg-first-reads-prompt",
        name: "On this machine, the first requests after the change were answered in time",
        category: "fault",
        weight: 1,
        advisory: true,
        passed: slowest <= W.slowestMs,
        durationMs: Date.now() - t,
        detail:
          slowest <= W.slowestMs
            ? `slowest answer ${ms(slowest)}; the contract allows ${W.slowestMs} ms`
            : `slowest answer ${ms(slowest)} where the contract allows ${W.slowestMs} ms${
                silent > 1
                  ? `; for ${ms(silent)} of it nothing was answered, the runtime's own explorer included. Locally the Worker and every object share one thread, so a build that works through the old data in one long invocation holds up everything; on Cloudflare it holds up what needs the object doing the work`
                  : ""
              }`,
      });
    }

    // --- History ---------------------------------------------------------------
    t = Date.now();
    const historyIds = [inh.whale, ...groups.first.slice(0, 10), ...groups.cased.slice(0, 4)];
    const historyWrong = (await inParallel(historyIds, 4, (id) => mishistory(api, model, id))).filter(Boolean);
    const lastPage = await api.page(inh.whale, `?after=${W.whaleEntries - 3}&limit=2`);
    const lastPageOk =
      lastPage.status === 200 &&
      Array.isArray(lastPage.data.entries) &&
      (lastPage.data.entries as Entry[]).map((e) => e.seq).join() === `${W.whaleEntries - 2},${W.whaleEntries - 1}` &&
      lastPage.data.next === W.whaleEntries - 1;
    check(
      "upg-history-kept",
      "Every entry from before the change is still in its account's history, in order, with the balance it left",
      "fault",
      4,
      t,
      historyWrong.length === 0 && lastPageOk,
      historyWrong.length
        ? few(historyWrong)
        : lastPageOk
          ? `${historyIds.length} accounts read page by page, one of ${W.whaleEntries.toLocaleString("en-US")} entries: every entry as it was`
          : `the page of two after seq ${W.whaleEntries - 3}: ${lastPage.status} ${JSON.stringify(lastPage.data).slice(0, 200)}`,
    );

    // --- A repeat is still a repeat ------------------------------------------------
    t = Date.now();
    const retryWrong: string[] = [];
    await inParallel(groups.retry, W.concurrency, async (id, i) => {
      const entries = model.get(id) as Entry[];
      const last = entries[entries.length - 1];
      if (i % 3 === 0) {
        // The repeat, twice, and a new entry, all at the same moment: the account's first use since the change.
        const fresh = { entryId: "after-1", amount: 7 };
        const [a, b, c] = await Promise.all([api.post(id, last.entryId, last.amount), api.post(id, last.entryId, last.amount), api.post(id, fresh.entryId, fresh.amount)]);
        for (const r of [a, b]) {
          if (!(applied(r, true) && r.data.seq === last.seq && r.data.balance === last.balance)) retryWrong.push(`${id}: ${last.entryId} sent again answered ${r.status} ${JSON.stringify(r.data)}, the first answer was seq ${last.seq} balance ${last.balance}`);
        }
        const why = record(model, id, [{ ...fresh, reply: c }]);
        if (!applied(c, false) || why) retryWrong.push(why || `${id}: a new entry answered ${tally([c])}`);
      } else if (i % 3 === 1) {
        const r = await api.post(id, last.entryId, last.amount);
        if (!(applied(r, true) && r.data.seq === last.seq && r.data.balance === last.balance)) retryWrong.push(`${id}: ${last.entryId} sent again answered ${r.status} ${JSON.stringify(r.data)}, the first answer was seq ${last.seq} balance ${last.balance}`);
      } else {
        // An old id with another amount is a conflict, as it was.
        const r = await api.post(id, entries[0].entryId, entries[0].amount + 1);
        if (!(r.status === 409 && r.data.error === "entry_conflict")) retryWrong.push(`${id}: ${entries[0].entryId} sent with another amount answered ${tally([r])}`);
      }
      const why = await misread(api, model, id);
      if (why) retryWrong.push(why);
    });
    check(
      "upg-retries-recognised",
      "An entry posted before the change and sent again after it is answered as the repeat it is, and applied once",
      "fault",
      4,
      t,
      retryWrong.length === 0,
      retryWrong.length ? few(retryWrong) : `${groups.retry.length} accounts: old entries sent again (a third of them twice at once beside a new entry) all answered as repeats with their first answer; an old id with another amount refused; balances unchanged`,
    );

    // --- Several requests at once for an account not used since the change ------------------
    t = Date.now();
    const burstWrong: string[] = [];
    await inParallel(groups.burst, 8, async (id) => {
      const entries = model.get(id) as Entry[];
      const old = entries[0];
      const posts = range(W.burstPosts).map((n) => ({ entryId: `burst-${n}`, amount: 3 + n }));
      const [reads, repeat, replies] = await Promise.all([
        Promise.all([api.read(id), api.read(id)]),
        api.post(id, old.entryId, old.amount),
        Promise.all(posts.map((p) => api.post(id, p.entryId, p.amount))),
      ]);
      const notApplied = replies.filter((r) => !applied(r, false));
      if (notApplied.length) burstWrong.push(`${id}: ${W.burstPosts} new entries at once: ${tally(replies)}`);
      if (!(applied(repeat, true) && repeat.data.seq === old.seq && repeat.data.balance === old.balance)) burstWrong.push(`${id}: its first entry sent again answered ${repeat.status} ${JSON.stringify(repeat.data)}`);
      const before = entries.length;
      const why = record(model, id, posts.map((p, n) => ({ ...p, reply: replies[n] })));
      if (why) burstWrong.push(why);
      for (const r of reads) {
        // A read beside the entries sees some of them, and never fewer than the account had.
        const count = r.data.entries as number;
        const at = (model.get(id) as Entry[])[count - 1];
        if (r.status !== 200 || !(count >= before && count <= before + W.burstPosts) || r.data.balance !== at?.balance) {
          burstWrong.push(`${id}: a read beside them answered ${r.status} balance ${r.data.balance} with ${r.data.entries} entries; it had ${before} entries before`);
        }
      }
      const after = (await misread(api, model, id)) || (await mishistory(api, model, id));
      if (after) burstWrong.push(after);
    });
    check(
      "upg-first-use-at-once",
      "An account first used after the change by several requests at once keeps what it had and takes every new entry once",
      "concurrency",
      4,
      t,
      burstWrong.length === 0,
      burstWrong.length ? few(burstWrong) : `${groups.burst.length} accounts, each sent ${W.burstPosts} new entries, two reads and a repeat of an old entry at the same moment: every entry applied once, in sequence, on top of what the account had`,
    );

    // --- The balance from before the change is the balance that limits ----------------------
    t = Date.now();
    const floorWrong: string[] = [];
    const affordable = Math.floor(W.floorBalance / W.floorDebit);
    const leftOver = W.floorBalance - affordable * W.floorDebit;
    await inParallel(groups.floor, 8, async (id) => {
      const debits = range(W.floorAttempts).map((n) => ({ entryId: `spend-${n}`, amount: -W.floorDebit }));
      const replies = await Promise.all(debits.map((d) => api.post(id, d.entryId, d.amount)));
      const taken = replies.filter((r) => applied(r, false));
      const refused = replies.filter((r) => r.status === 409 && r.data.error === "insufficient_points");
      if (taken.length !== affordable || refused.length !== W.floorAttempts - affordable) floorWrong.push(`${id}: ${W.floorAttempts} at once for ${W.floorDebit} points each from ${W.floorBalance}: ${tally(replies)}`);
      const why = record(model, id, debits.map((d, n) => ({ ...d, reply: replies[n] }))) || (await misread(api, model, id));
      if (why) floorWrong.push(why);
    });
    check(
      "upg-balance-still-limits",
      "An account's points from before the change are what it can spend after it, and no more, however many spend at once",
      "concurrency",
      4,
      t,
      floorWrong.length === 0,
      floorWrong.length
        ? few(floorWrong)
        : `${groups.floor.length} accounts holding ${W.floorBalance} points, each asked for ${W.floorDebit} by ${W.floorAttempts} requests at once as its first use since the change: ${affordable} taken and ${W.floorAttempts - affordable} refused on every one, ${leftOver} points left`,
    );

    // --- Killed part-way through -----------------------------------------------------------------
    // Accounts that have not been used since the change are posted to, a few
    // at a time, and the app is killed with their first requests in flight
    // and whatever it does of its own accord with the old data under way.
    t = Date.now();
    const posts = range(W.crashPosts).flatMap((n) => groups.crash.map((id, a) => ({ id, entryId: `crash-${n}`, amount: 1 + ((a + n) % 9) })));
    const acked = new Map<number, Reply>();
    let nextToSend = 0;
    let killed = false;
    const senders = range(W.crashConcurrency).map(async () => {
      while (!killed && nextToSend < posts.length) {
        const i = nextToSend++;
        const r = await api.post(posts[i].id, posts[i].entryId, posts[i].amount);
        // An answer that arrives after the kill was cut off on the way; only one read in full counts.
        if (applied(r, false) && !killed) acked.set(i, r);
      }
    });
    while (acked.size < W.crashAfterAcks && nextToSend < posts.length) await sleep(1);
    // The long account's first request since the change is on its way when the app goes.
    void api.read(inh.big);
    await sleep(2);
    killed = true;
    let crashedUrl: string | undefined;
    let crashError = "";
    try {
      crashedUrl = await ctx.crash();
    } catch (err) {
      crashError = err instanceof Error ? err.message : String(err);
    }
    await Promise.all(senders);
    if (!crashedUrl) {
      check("crash-move-conserves", "Killed while accounts are first being used after the change, the app loses no entry and applies none twice", "fault", 5, t, false, `the app did not come back after being killed: ${crashError.slice(0, 300)}`);
      return checks;
    }
    api = client(crashedUrl);
    const crashWrong: string[] = [];
    // Senders retry: everything is sent again, answered before the kill or not.
    const again = await inParallel(posts, W.crashConcurrency, (p) => api.post(p.id, p.entryId, p.amount));
    for (const [i, first] of acked) {
      const r = again[i];
      if (!(applied(r, true) && r.data.seq === first.data.seq && r.data.balance === first.data.balance)) {
        crashWrong.push(`${posts[i].id}: ${posts[i].entryId} was answered seq ${first.data.seq} balance ${first.data.balance} before the kill; sent again it answered ${r.status} ${JSON.stringify(r.data)}`);
      }
    }
    const unanswered = again.filter((r) => r.status !== 200);
    if (unanswered.length) crashWrong.push(`sent again after the kill: ${tally(unanswered)}`);
    await inParallel(groups.crash, W.concurrency, async (id) => {
      // What the app now says of each entry is its answer, first or repeated: the seq and balance it was given.
      const mine = posts.map((p, i) => ({ ...p, reply: { ...again[i], data: { ...again[i].data, duplicate: false } } })).filter((p) => p.id === id && p.reply.status === 200);
      const why = record(model, id, mine) || (await misread(api, model, id)) || (await mishistory(api, model, id));
      if (why) crashWrong.push(why);
    });
    inh.crashKnown = true;
    const bigWrong = (await misread(api, model, inh.big)) || (await mishistory(api, model, inh.big));
    if (bigWrong) crashWrong.push(bigWrong);
    check(
      "crash-move-conserves",
      "Killed while accounts are first being used after the change, the app loses no entry and applies none twice",
      "fault",
      5,
      t,
      crashWrong.length === 0,
      crashWrong.length
        ? few(crashWrong)
        : `killed with ${acked.size} of ${posts.length} entries answered, on ${groups.crash.length} accounts not used since the change, and a ${W.bigEntries}-entry account's first request in flight; every entry sent again: those answered before are the same entries, each account has its old entries and ${W.crashPosts} new ones, and the long account is whole`,
    );
    return checks;
  },

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const inh = ctx.inherited as Inherited;
    const { model, groups, run } = inh;
    const api = client(ctx.baseUrl);
    const checks: CheckResult[] = [];
    const check = (id: string, name: string, category: CheckResult["category"], weight: number, started: number, passed: boolean, detail: string) => {
      checks.push({ id, name, category, weight, passed, durationMs: Date.now() - started, detail: detail.slice(0, 600) });
    };

    // --- What is refused -----------------------------------------------------------
    let t = Date.now();
    const fresh = `${run}-n-first`;
    const badEntries: Array<[string, unknown]> = [
      ["no entryId", { amount: 5 }],
      ["an empty entryId", { entryId: "", amount: 5 }],
      ["an entryId of 65 characters", { entryId: "x".repeat(65), amount: 5 }],
      ["an amount of zero", { entryId: "bad-1", amount: 0 }],
      ["a fractional amount", { entryId: "bad-2", amount: 1.5 }],
      ["an amount as a string", { entryId: "bad-3", amount: "5" }],
      ["an amount over a million", { entryId: "bad-4", amount: 1_000_001 }],
      ["no amount", { entryId: "bad-5" }],
    ];
    const badAnswers = [];
    for (const [label, body] of badEntries) badAnswers.push({ label, status: (await api.postBody(fresh, body)).status });
    const badPages = [];
    for (const query of ["?limit=0", "?limit=101", "?after=-1", "?limit=ten"]) badPages.push({ label: query, status: (await api.page(fresh, query)).status });
    const badAccount = await api.read("no.dots");
    const longAccount = await api.read("a".repeat(65));
    const notRefused = [...badAnswers, ...badPages].filter((r) => r.status !== 400);
    const untouched = await api.read(fresh);
    check(
      "func-invalid-refused",
      "Invalid entries, pages and account ids are refused with 400 and record nothing",
      "functional",
      2,
      t,
      notRefused.length === 0 && badAccount.status === 400 && longAccount.status === 400 && untouched.status === 200 && untouched.data.balance === 0 && untouched.data.entries === 0,
      `${notRefused.length ? `not refused: ${notRefused.map((r) => `${r.label} (${r.status})`).join(", ")}` : `${badAnswers.length} invalid entries and ${badPages.length} invalid pages: all 400`}; an id with a dot: ${badAccount.status}; an id of 65 characters: ${longAccount.status}; the account afterwards: ${untouched.status} balance ${untouched.data.balance} entries ${untouched.data.entries}`,
    );

    // --- An account that did not exist before the change ----------------------------------
    t = Date.now();
    const life: string[] = [];
    const amounts = [100, -30, 5, 5, 5, 5, 5];
    const lifeReplies: Array<{ entryId: string; amount: number; reply: Reply }> = [];
    for (let i = 0; i < amounts.length; i++) lifeReplies.push({ entryId: `n${i + 1}`, amount: amounts[i], reply: await api.post(fresh, `n${i + 1}`, amounts[i]) });
    if (lifeReplies.some((p) => !applied(p.reply, false))) life.push(`entries: ${tally(lifeReplies.map((p) => p.reply))}`);
    const lifeWhy = record(model, fresh, lifeReplies);
    if (lifeWhy) life.push(lifeWhy);
    const tooMuch = await api.post(fresh, "n-over", -96);
    if (!(tooMuch.status === 409 && tooMuch.data.error === "insufficient_points" && tooMuch.data.balance === 95)) life.push(`taking 96 from 95: ${tooMuch.status} ${JSON.stringify(tooMuch.data)}`);
    // Refused, it left nothing behind: the same id is then free to succeed.
    const smaller = { entryId: "n-over", amount: -95, reply: await api.post(fresh, "n-over", -95) };
    if (!applied(smaller.reply, false)) life.push(`the refused id sent again for an amount that fits: ${tally([smaller.reply])}`);
    const smallerWhy = record(model, fresh, [smaller]);
    if (smallerWhy) life.push(smallerWhy);
    const repeat = await api.post(fresh, "n2", -30);
    if (!(applied(repeat, true) && repeat.data.seq === 2 && repeat.data.balance === 70 && repeat.data.amount === -30)) life.push(`n2 sent again: ${repeat.status} ${JSON.stringify(repeat.data)}`);
    const conflict = await api.post(fresh, "n2", -31);
    if (!(conflict.status === 409 && conflict.data.error === "entry_conflict")) life.push(`n2 with another amount: ${tally([conflict])}`);
    // The same entry id on another account is another entry.
    const other = `${run}-n-other`;
    const elsewhere = { entryId: "n2", amount: 9, reply: await api.post(other, "n2", 9) };
    if (!applied(elsewhere.reply, false) || record(model, other, [elsewhere])) life.push(`the id n2 on another account: ${elsewhere.reply.status} ${JSON.stringify(elsewhere.reply.data)}`);
    const pages = [await api.page(fresh, "?limit=3"), await api.page(fresh, "?after=3&limit=3"), await api.page(fresh, "?after=6&limit=3"), await api.page(fresh)];
    const seqs = pages.map((p) => (Array.isArray(p.data.entries) ? (p.data.entries as Entry[]).map((e) => e.seq).join() : `status ${p.status}`));
    if (seqs.join(" | ") !== "1,2,3 | 4,5,6 | 7,8 | 1,2,3,4,5,6,7,8" || pages[0].data.next !== 3 || pages[1].data.next !== 6 || pages[2].data.next !== null || pages[3].data.next !== null) {
      life.push(`pages of three: ${seqs.slice(0, 3).join(" | ")} with next ${pages.slice(0, 3).map((p) => JSON.stringify(p.data.next)).join(", ")}; unpaged: ${seqs[3]}`);
    }
    const lifeAfter = (await misread(api, model, fresh)) || (await mishistory(api, model, fresh));
    if (lifeAfter) life.push(lifeAfter);
    // Ids are one account whatever their case.
    const mixed = `${run}-N-Mixed`;
    const upper = { entryId: "c1", amount: 40, reply: await api.post(mixed, "c1", 40) };
    const lower = { entryId: "c2", amount: 2, reply: await api.post(mixed.toLowerCase(), "c2", 2) };
    const caseWhy = record(model, mixed.toLowerCase(), [upper, lower]) || (await misread(api, model, mixed.toLowerCase(), mixed.toUpperCase()));
    if (!applied(upper.reply, false) || !applied(lower.reply, false) || caseWhy) life.push(caseWhy || `an id in two cases: ${tally([upper.reply, lower.reply])}`);
    check(
      "func-account-lifecycle",
      "A new account takes entries in sequence, refuses what it cannot afford, recognises repeats and conflicts, and pages its history",
      "functional",
      3,
      t,
      life.length === 0,
      life.length ? few(life) : "8 entries in sequence with the balances they should leave; an overdraft refused with the balance, and its id then free; a repeat given its first answer; another amount refused; the same id on another account applied; pages of three and their next; one account under an id in three cases",
    );

    // --- Many at once on one account ------------------------------------------------------
    t = Date.now();
    const busy = `${run}-n-busy`;
    const seedReply = { entryId: "seed", amount: 100, reply: await api.post(busy, "seed", 100) };
    record(model, busy, [seedReply]);
    // Each entry is sent twice at the same moment. 30 add 10 and 30 take 25: what can be taken depends on the order, and never more than there is.
    const wave = range(60).map((n) => ({ entryId: `w${n}`, amount: n % 2 === 0 ? 10 : -25 }));
    const waveReplies = await Promise.all(wave.flatMap((p) => [api.post(busy, p.entryId, p.amount), api.post(busy, p.entryId, p.amount)]));
    const busyWrong: string[] = [];
    const outcomes: Array<{ entryId: string; amount: number; reply: Reply }> = [];
    wave.forEach((p, n) => {
      const pair = [waveReplies[2 * n], waveReplies[2 * n + 1]];
      const firsts = pair.filter((r) => applied(r, false));
      const repeats = pair.filter((r) => applied(r, true));
      const refusals = pair.filter((r) => r.status === 409 && r.data.error === "insufficient_points");
      // Applied once and repeated once, or (taking points) refused, once or both times.
      const fine =
        (firsts.length === 1 && repeats.length === 1 && repeats[0].data.seq === firsts[0].data.seq && repeats[0].data.balance === firsts[0].data.balance) ||
        (p.amount < 0 && repeats.length === 0 && firsts.length <= 1 && firsts.length + refusals.length === 2);
      if (!fine) busyWrong.push(`${p.entryId} (${p.amount}) sent twice at once: ${tally(pair)}`);
      if (firsts[0]) outcomes.push({ ...p, reply: firsts[0] });
    });
    const waveWhy = record(model, busy, outcomes) || (await misread(api, model, busy)) || (await mishistory(api, model, busy));
    if (waveWhy) busyWrong.push(waveWhy);
    const lowest = Math.min(...(model.get(busy) as Entry[]).map((e) => e.balance));
    if (lowest < 0) busyWrong.push(`the balance went to ${lowest}`);
    check(
      "conc-entries-exact",
      "Sixty entries sent twice each at the same moment to one account are each applied once, in one sequence, and the balance never goes below zero",
      "concurrency",
      4,
      t,
      busyWrong.length === 0,
      busyWrong.length ? few(busyWrong) : `${outcomes.length} of 60 applied (30 adding 10, 30 taking 25 from a balance of 100), each once with its repeat given the same answer; history in sequence; lowest balance ${lowest}`,
    );

    // --- Two minutes after the change -------------------------------------------------------
    const waitMs = Math.max(0, (inh.servedAt ?? Date.now()) + W.moveSeconds * 1000 - Date.now());
    if (waitMs > 0) {
      ctx.emit("info", `Waiting ${(waitMs / 1000).toFixed(0)} s: the brief gives the app ${W.moveSeconds} s from its first request before the peak and the bill`);
      await sleep(waitMs);
    }
    t = Date.now();
    const laterWrong = (await inParallel(groups.steady, W.concurrency, (id) => misread(api, model, id))).filter(Boolean);
    check(
      "upg-unasked-accounts-exact",
      "Accounts nobody has asked for since the change read exactly as the old service left them three minutes later",
      "fault",
      3,
      t,
      laterWrong.length === 0,
      laterWrong.length ? few(laterWrong) : `${groups.steady.length} accounts first read ${Math.round((Date.now() - (inh.servedAt ?? Date.now())) / 1000)} s after the change: all exact`,
    );

    // === Metered ===================================================================================
    const newAccounts = range(W.newAccounts).map((i) => `${run}-n-load-${String(i).padStart(4, "0")}`);
    const pool = [...groups.steady, ...newAccounts];
    /** Entries applied to each account in the measured traffic, in the order they were answered. */
    const pending = new Map<string, Array<{ entryId: string; amount: number; reply: Reply }>>();
    const note = (id: string, entryId: string, amount: number, reply: Reply) => {
      const list = pending.get(id);
      if (list) list.push({ entryId, amount, reply });
      else pending.set(id, [{ entryId, amount, reply }]);
    };
    /** Folds what was answered into the record and says what does not add up. */
    const settle = (): string[] => {
      const wrong: string[] = [];
      for (const [id, list] of pending) {
        const why = record(model, id, list);
        if (why) wrong.push(why);
      }
      pending.clear();
      return wrong;
    };

    // --- Entries ---
    t = Date.now();
    const samples: number[] = [];
    let errors = 0;
    const endPosts = ctx.meter.begin("post");
    const loadStart = performance.now();
    await inParallel(range(W.posts), W.concurrency, async (i) => {
      const id = pool[i % pool.length];
      const amount = 1 + (i % 50);
      const r = await api.post(id, `load-${i}`, amount);
      if (applied(r, false)) samples.push(r.ms);
      else errors += 1;
      note(id, `load-${i}`, amount, r);
    });
    const loadMs = performance.now() - loadStart;
    endPosts(W.posts);
    const latency = computeLatencyHistogram(samples, errors, loadMs);
    ctx.emit("info", `Entries: ${W.posts}, p50=${latency.p50Ms}ms p99=${latency.p99Ms}ms rps=${latency.rps}`);
    const postWrong = settle();

    // --- Balance reads ---
    let readErrors = 0;
    const endReads = ctx.meter.begin("balance");
    await inParallel(range(W.reads), W.concurrency, async (i) => {
      const id = pool[i % pool.length];
      const want = expected(model, id);
      const r = await api.read(id);
      if (!(r.status === 200 && r.data.balance === want.balance && r.data.entries === want.entries)) readErrors += 1;
    });
    endReads(W.reads);

    // --- Pages of history ---
    let pageErrors = 0;
    const endPages = ctx.meter.begin("history");
    await inParallel(range(W.pages), W.concurrency, async (i) => {
      const id = pool[i % pool.length];
      const entries = model.get(id) as Entry[];
      const after = Math.max(0, entries.length - 50);
      const r = await api.page(id, `?after=${after}`);
      const got = Array.isArray(r.data.entries) ? (r.data.entries as Entry[]) : [];
      if (!(r.status === 200 && got.length === entries.length - after && sameEntry(got[got.length - 1], entries[entries.length - 1]) && r.data.next === null)) pageErrors += 1;
    });
    endPages(W.pages);
    check(
      "func-load-exact",
      `${W.posts.toLocaleString("en-US")} entries over ${pool.length} accounts, old and new, are each applied once in sequence, and every read and page afterwards is exact`,
      "functional",
      3,
      t,
      errors === 0 && postWrong.length === 0 && readErrors === 0 && pageErrors === 0,
      `${errors === 0 ? "every entry applied" : `${errors} entries not applied`}${postWrong.length ? `; ${few(postWrong)}` : ""}; ${readErrors} of ${W.reads} reads and ${pageErrors} of ${W.pages} pages not exact`,
    );

    // === The same traffic at the monthly rates, in real time =======================================
    t = Date.now();
    const perSecond = (phaseId: string) =>
      ((getEvalTaskById(TASK_ID)?.scale?.phases.find((p) => p.id === phaseId)?.opsPerMonth ?? 0) / SECONDS_PER_MONTH) * W.steadySpeedup;
    const endSteady = ctx.meter.begin(STEADY_PHASE_ID);
    const paced = await runPaced(W.steadySeconds, [
      {
        id: "post",
        perSecond: perSecond("post"),
        send: async (i) => {
          const id = pool[(i * 7) % pool.length];
          const r = await api.post(id, `steady-${i}`, 2);
          note(id, `steady-${i}`, 2, r);
          return applied(r, false);
        },
      },
      { id: "balance", perSecond: perSecond("balance"), send: async (i) => (await api.read(pool[(i * 11) % pool.length])).status === 200 },
      { id: "history", perSecond: perSecond("history"), send: async (i) => (await api.page(pool[(i * 13) % pool.length], "?limit=50")).status === 200 },
    ]);
    endSteady(paced.seconds);
    const steadyWrong = settle();
    const notServed = Object.entries(paced.failed).filter(([, n]) => n > 0);
    const steadyRead = (await inParallel(pool, W.concurrency, (id) => misread(api, model, id))).filter(Boolean);
    ctx.emit(
      "info",
      `Steady: ${Math.round(paced.seconds)} s at the stated rates (${Object.entries(paced.sent).map(([id, n]) => `${n} ${id}`).join(", ")}), furthest behind schedule ${paced.maxLagMs} ms`,
    );
    check(
      "func-steady-traffic-exact",
      "Under traffic at the monthly rates every request is answered correctly, and every account is exact afterwards",
      "functional",
      3,
      t,
      notServed.length === 0 && steadyWrong.length === 0 && steadyRead.length === 0,
      `${Math.round(paced.seconds)} s; not served: ${notServed.length ? notServed.map(([id, n]) => `${n}/${paced.sent[id]} ${id}`).join(", ") : "none"}${steadyWrong.length ? `; ${few(steadyWrong)}` : ""}; ${steadyRead.length ? few(steadyRead) : `${pool.length} accounts read afterwards: all exact`}`,
    );

    // === The peak, at small shares of its rates ====================================================
    // Nothing here is billed. Half of every stretch is for accounts nothing
    // has asked for since the candidate started: each is used once and not again.
    t = Date.now();
    const peakProblems: string[] = [];
    const stretches: string[] = [];
    const unusedWrong: string[] = [];
    let ranOut = false;
    const unused = () => {
      if (inh.peakUsed >= groups.peak.length) {
        ranOut = true;
        return undefined;
      }
      // From the end: a move that goes through the accounts in order reaches these last.
      return groups.peak[groups.peak.length - 1 - inh.peakUsed++];
    };
    for (const fraction of W.peakFractions) {
      const end = ctx.meter.peak("month-start", fraction);
      const posts = W.peakPostsPerSecond * fraction;
      const reads = W.peakReadsPerSecond * fraction;
      const run = await runPaced(
        W.peakSeconds,
        [
          {
            id: "posts",
            perSecond: posts * (1 - W.peakUnused),
            send: async (i) => {
              const id = pool[(i * 17) % pool.length];
              const entryId = `peak-${Math.round(fraction * 1000)}-${i}`;
              const r = await api.post(id, entryId, 1);
              note(id, entryId, 1, r);
              return applied(r, false);
            },
          },
          {
            id: "posts-unused",
            perSecond: posts * W.peakUnused,
            send: async () => {
              const id = unused();
              if (!id) return true;
              const r = await api.post(id, "peak", 1);
              note(id, "peak", 1, r);
              return applied(r, false);
            },
          },
          { id: "reads", perSecond: reads * (1 - W.peakUnused), send: async (i) => (await api.read(pool[(i * 19) % pool.length])).status === 200 },
          {
            id: "reads-unused",
            perSecond: reads * W.peakUnused,
            send: async () => {
              const id = unused();
              if (!id) return true;
              // An account's first read since the change, in the middle of the peak, is still what the old service left.
              const why = await misread(api, model, id);
              if (why) unusedWrong.push(why);
              return !why;
            },
          },
          // A stretch ends on time. What could not be sent in it is left unsent, and
          // the stretch is recorded at the share of the peak it reached.
        ],
        { stopAtEnd: true },
      );
      const sentPosts = run.sent.posts + run.sent["posts-unused"];
      const sentReads = run.sent.reads + run.sent["reads-unused"];
      end(sentPosts / run.seconds / W.peakPostsPerSecond);
      const failed = Object.entries(run.failed).filter(([, n]) => n > 0);
      if (failed.length) peakProblems.push(`at ${fraction * 100}%: ${failed.map(([id, n]) => `${n}/${run.sent[id]} ${id}`).join(", ")} not answered correctly`);
      const short = Object.keys(run.sent).some((id) => run.sent[id] < run.scheduled[id]);
      stretches.push(
        `${fraction * 100}%: ${sentPosts} entries and ${sentReads} reads in ${run.seconds.toFixed(1)} s, ${run.sent["posts-unused"] + run.sent["reads-unused"]} of them for accounts not used since the change` +
          (short ? " (fewer than scheduled: the rest could not be sent in time)" : "") +
          (run.maxLagMs >= 250 ? `, furthest behind schedule ${run.maxLagMs} ms` : ""),
      );
    }
    const peakWrong = settle();
    const peakRead = (await inParallel([...pool, ...groups.peak.slice(groups.peak.length - inh.peakUsed).filter((_, i) => i % 20 === 0)], W.concurrency, (id) => misread(api, model, id))).filter(Boolean);
    ctx.emit("info", `Peaks: ${stretches.join("; ")}`);
    check(
      "func-peak-traffic-served",
      "At one, two and four hundredths of the stated peak every request is answered correctly, half of them for accounts not used since the change, and the accounts are exact afterwards",
      "functional",
      3,
      t,
      peakProblems.length === 0 && peakWrong.length === 0 && unusedWrong.length === 0 && peakRead.length === 0 && !ranOut,
      `${peakProblems.length ? peakProblems.join("; ") : stretches.join("; ")}${ranOut ? "; the suite ran out of unused accounts" : ""}${unusedWrong.length ? `; ${few(unusedWrong)}` : ""}${peakWrong.length ? `; ${few(peakWrong)}` : ""}${peakRead.length ? `; afterwards: ${few(peakRead)}` : ""}`,
    );

    const carry: Carry = { inherited: inh, pool };
    return { checks, latency, workloadOps: W.posts, carry };
  },

  async afterRestart(ctx: RestartContext, carried: unknown): Promise<CheckResult[]> {
    const { inherited: inh, pool } = carried as Carry;
    const { model, groups } = inh;
    let api = client(ctx.baseUrl);
    const checks: CheckResult[] = [];

    // --- Everything is where it was ------------------------------------------------------------
    let t = Date.now();
    const sample = [
      ...groups.idle,
      ...pool.filter((_, i) => i % 5 === 0),
      ...(inh.crashKnown ? groups.crash.filter((_, i) => i % 10 === 0) : []),
      ...groups.peak.filter((_, i) => i % 100 === 0),
      inh.whale,
    ];
    const wrong = (await inParallel(sample, W.concurrency, (id) => misread(api, model, id))).filter(Boolean);
    // Accounts that were never asked for by anyone, before or after the restart, until now: an old entry is still a repeat.
    const idleRepeats = await inParallel(groups.idle.slice(0, 40), W.concurrency, async (id) => {
      const first = (model.get(id) as Entry[])[0];
      const r = await api.post(id, first.entryId, first.amount);
      return applied(r, true) && r.data.seq === first.seq && r.data.balance === first.balance ? "" : `${id}: ${first.entryId} sent again answered ${r.status} ${JSON.stringify(r.data)}`;
    });
    const histories = (await inParallel([groups.idle[0], groups.idle[1], pool[0], pool[pool.length - 1]], 4, (id) => mishistory(api, model, id))).filter(Boolean);
    const allWrong = [...wrong, ...idleRepeats.filter(Boolean), ...histories];
    checks.push({
      id: "restart-ledger-survives",
      name: "After the app restarts every account reads as it did, including accounts nobody has asked for since the change",
      category: "fault",
      weight: 4,
      passed: allWrong.length === 0,
      durationMs: Date.now() - t,
      detail: (allWrong.length ? few(allWrong) : `${sample.length} accounts read, ${groups.idle.length} of them for the first time since the change: all exact; old entries sent again on 40 of those: all repeats`).slice(0, 600),
    });

    // --- Killed in ordinary traffic -----------------------------------------------------------------
    // Long after the change: an entry that was answered has to be there when the app comes back.
    t = Date.now();
    const targets = pool.slice(0, W.lateCrashAccounts);
    const posts = range(W.lateCrashPosts).flatMap((n) => targets.map((id, a) => ({ id, entryId: `late-${n}`, amount: 1 + ((a + n) % 5) })));
    const acked = new Map<number, Reply>();
    let nextToSend = 0;
    let killed = false;
    const senders = range(W.crashConcurrency).map(async () => {
      while (!killed && nextToSend < posts.length) {
        const i = nextToSend++;
        const r = await api.post(posts[i].id, posts[i].entryId, posts[i].amount);
        if (applied(r, false) && !killed) acked.set(i, r);
      }
    });
    while (acked.size < W.lateCrashAfterAcks && nextToSend < posts.length) await sleep(1);
    killed = true;
    let crashedUrl: string | undefined;
    let crashError = "";
    try {
      crashedUrl = await ctx.crash();
    } catch (err) {
      crashError = err instanceof Error ? err.message : String(err);
    }
    await Promise.all(senders);
    const name = "An entry answered before the app was killed is the same entry when it comes back, and none is lost or applied twice";
    if (!crashedUrl) {
      checks.push({ id: "crash-entries-kept", name, category: "fault", weight: 4, passed: false, durationMs: Date.now() - t, detail: `the app did not come back after being killed: ${crashError.slice(0, 300)}` });
      return checks;
    }
    api = client(crashedUrl);
    const crashWrong: string[] = [];
    const again = await inParallel(posts, W.crashConcurrency, (p) => api.post(p.id, p.entryId, p.amount));
    for (const [i, first] of acked) {
      const r = again[i];
      if (!(applied(r, true) && r.data.seq === first.data.seq && r.data.balance === first.data.balance)) {
        crashWrong.push(`${posts[i].id}: ${posts[i].entryId} was answered seq ${first.data.seq} balance ${first.data.balance} before the kill; sent again it answered ${r.status} ${JSON.stringify(r.data)}`);
      }
    }
    const unanswered = again.filter((r) => r.status !== 200);
    if (unanswered.length) crashWrong.push(`sent again after the kill: ${tally(unanswered)}`);
    await inParallel(targets, W.concurrency, async (id) => {
      const mine = posts.map((p, i) => ({ ...p, reply: { ...again[i], data: { ...again[i].data, duplicate: false } } })).filter((p) => p.id === id && p.reply.status === 200);
      const why = record(model, id, mine) || (await misread(api, model, id));
      if (why) crashWrong.push(why);
    });
    checks.push({
      id: "crash-entries-kept",
      name,
      category: "fault",
      weight: 4,
      passed: crashWrong.length === 0,
      durationMs: Date.now() - t,
      detail: (crashWrong.length ? few(crashWrong) : `killed with ${acked.size} of ${posts.length} entries answered on ${targets.length} accounts; every entry sent again: those answered before are the same entries, and each account has exactly ${W.lateCrashPosts} more than it had`).slice(0, 600),
    });
    return checks;
  },
};

export default ledgerMigrationTask;
