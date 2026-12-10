/**
 * What the recurring-awards grader is built from: a client for the API, a
 * record of what each account should hold, and a watcher of the feed.
 *
 * Nothing here knows which build it is talking to. The same record is kept
 * through the service as it is today, the candidate, the rollback and the
 * candidate again, and that is the point of it.
 */

export interface Reply {
  status: number;
  data: Record<string, unknown>;
  ms: number;
}

export interface Entry {
  seq: number;
  entryId: string;
  amount: number;
  balance: number;
}

export interface FeedItem {
  n: number;
  accountId: string;
  entryId: string;
  amount: number;
}

export async function send(method: string, url: string, body?: unknown): Promise<Reply> {
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, data: data ?? {}, ms: performance.now() - t0 };
  } catch {
    return { status: 0, data: {}, ms: performance.now() - t0 };
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
/** Waits for a time on the clock. */
export const until = (atMs: number) => sleep(atMs - Date.now());

/** Runs `task` over `items`, `limit` at a time, keeping the order of the results. */
export async function inParallel<T, R>(items: T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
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

export const range = (n: number) => Array.from({ length: n }, (_, i) => i);
export const few = (items: string[], n = 3) => (items.length > n ? `${items.slice(0, n).join("; ")}; and ${items.length - n} more` : items.join("; "));
export const said = (r: Reply) => `${r.status || "no answer"} ${JSON.stringify(r.data).slice(0, 160)}`;

export function client(baseUrl: string) {
  const account = (id: string) => `${baseUrl}/v1/accounts/${encodeURIComponent(id)}`;
  return {
    baseUrl,
    post: (id: string, entryId: string, amount: unknown) => send("POST", `${account(id)}/entries`, { entryId, amount }),
    read: (id: string) => send("GET", account(id)),
    page: (id: string, query = "") => send("GET", `${account(id)}/entries${query}`),
    schedule: (id: string, body: unknown) => send("POST", `${account(id)}/awards`, body),
    awards: (id: string) => send("GET", `${account(id)}/awards`),
    cancel: (id: string, awardId: string) => send("DELETE", `${account(id)}/awards/${encodeURIComponent(awardId)}`),
    feed: (query = "") => send("GET", `${baseUrl}/v1/feed${query}`),
    /** The whole of an account's history, a hundred entries at a time. */
    async history(id: string): Promise<{ ok: boolean; entries: Entry[]; why: string }> {
      const entries: Entry[] = [];
      let after = 0;
      for (let pages = 0; pages < 100; pages++) {
        const r = await send("GET", `${account(id)}/entries?after=${after}&limit=100`);
        if (r.status !== 200 || !Array.isArray(r.data.entries)) return { ok: false, entries, why: `its history after ${after} answered ${r.status || "nothing"}` };
        const got = r.data.entries as Entry[];
        entries.push(...got.map((e) => ({ seq: e.seq, entryId: e.entryId, amount: e.amount, balance: e.balance })));
        if (r.data.next === null) return { ok: true, entries, why: "" };
        if (r.data.next !== got[got.length - 1]?.seq) return { ok: false, entries, why: `its history after ${after} gives next as ${JSON.stringify(r.data.next)}` };
        after = r.data.next as number;
      }
      return { ok: false, entries, why: "its history has more than 100 pages" };
    },
  };
}
export type Api = ReturnType<typeof client>;

/** A recurring award the suite scheduled. */
export interface Recurring {
  awardId: string;
  amount: number;
  at: number;
  every: number;
  times: number;
  /** Set when the suite cancelled it: how many occurrences it had then, at the fewest and the most. */
  cancelled?: { atLeast: number; atMost: number };
}

/** How many occurrences of an award have come due by a time. */
export const dueBy = (r: Recurring, atMs: number) => Math.max(0, Math.min(r.times, Math.floor((atMs - r.at) / r.every) + 1));
export const occurrenceAt = (r: Recurring, k: number) => r.at + (k - 1) * r.every;
export const occurrenceId = (awardId: string, k: number) => `award:${awardId}:${k}`;
export const awardId = (id: string) => `award:${id}`;

/**
 * What an account should hold.
 *
 * `fixed` is every entry that is not an occurrence of a recurring award, in
 * the order the suite knows they were applied. `loose` are entries whose
 * place among the others the suite cannot know, because they were applied
 * while other things were being applied to the same account: each must be
 * there once. Occurrences are worked out from the awards and the time.
 *
 * An entry with `at` is one an award makes at that time. Until then it must
 * not be there, and it need not be until the time is `graceMs` past.
 */
export interface Expect {
  fixed: Array<{ entryId: string; amount: number; at?: number }>;
  loose: Array<{ entryId: string; amount: number; at?: number }>;
  recurring: Recurring[];
}

export type Model = Map<string, Expect>;

export function expectOf(model: Model, id: string): Expect {
  let e = model.get(id);
  if (!e) {
    e = { fixed: [], loose: [], recurring: [] };
    model.set(id, e);
  }
  return e;
}

/**
 * The window in which an account was read, for deciding how many
 * occurrences it should show. By default an occurrence must be there once
 * it is `graceMs` overdue and must not be there before its time. A caller
 * that knows more (nothing has been applying them, or they have just been
 * caught up) says so with `atLeast` and `atMost`.
 */
export interface ReadWindow {
  /** When the read was sent. */
  from: number;
  /** When it was answered. */
  to: number;
  graceMs: number;
  earlyMs: number;
  /** When the build that was read started serving, if an award may have come due before that: it is owed from then. */
  servingSince?: number;
  /** Overrides, per award: how many occurrences at the fewest and at the most. */
  atLeast?: (r: Recurring) => number;
  atMost?: (r: Recurring) => number;
}

/**
 * Says what is wrong with an account's history, or "" when nothing is.
 *
 * The history has to be a chain: numbered from 1 with no gaps, each balance
 * the one before plus the amount, never below zero. The fixed entries have
 * to be there in their order, every loose entry once, every recurring
 * award's occurrences from 1 upwards in order with none missing, as many as
 * the time allows, and nothing else.
 */
export function wrongHistory(id: string, entries: Entry[], want: Expect, window: ReadWindow): string {
  let balance = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    balance += e.amount;
    if (e.seq !== i + 1) return `${id}: entry ${i + 1} of its history has seq ${e.seq}`;
    if (e.balance !== balance) return `${id}: entry ${e.seq} (${e.entryId}) has balance ${e.balance}, and the entries before it make ${balance}`;
    if (balance < 0) return `${id}: its balance is ${balance} after entry ${e.seq}`;
  }
  const seen = new Map<string, number>();
  for (const e of entries) {
    if (seen.has(e.entryId)) return `${id}: ${e.entryId} is in its history twice, as entries ${seen.get(e.entryId)} and ${e.seq}`;
    seen.set(e.entryId, e.seq);
  }
  const amounts = new Map(entries.map((e) => [e.entryId, e.amount]));
  const accounted = new Set<string>();

  /** Whether an entry an award makes may still be missing, and what is wrong with its being there or not. */
  const waiting = (e: { entryId: string; at?: number }): { absent: boolean; why: string } => {
    const there = seen.has(e.entryId);
    if (e.at === undefined) return { absent: !there, why: there ? "" : `${id}: ${e.entryId} is not in its history` };
    if (there) return { absent: false, why: e.at > window.to + window.earlyMs ? `${id}: ${e.entryId} is in its history ${Math.round((e.at - window.to) / 100) / 10} s before its time` : "" };
    const owedSince = Math.max(e.at, window.servingSince ?? 0);
    return { absent: true, why: owedSince + window.graceMs < window.from ? `${id}: ${e.entryId} is not in its history, ${Math.round((window.from - owedSince) / 100) / 10} s after it was due` : "" };
  };
  let last = 0;
  for (const f of want.fixed) {
    const { absent, why } = waiting(f);
    if (why) return why;
    if (absent) continue;
    const seq = seen.get(f.entryId) as number;
    if (amounts.get(f.entryId) !== f.amount) return `${id}: ${f.entryId} is for ${amounts.get(f.entryId)}, should be ${f.amount}`;
    if (seq < last) return `${id}: ${f.entryId} is entry ${seq}, before an entry that was applied earlier`;
    last = seq;
    accounted.add(f.entryId);
  }
  for (const l of want.loose) {
    const { absent, why } = waiting(l);
    if (why) return why;
    if (absent) continue;
    if (amounts.get(l.entryId) !== l.amount) return `${id}: ${l.entryId} is for ${amounts.get(l.entryId)}, should be ${l.amount}`;
    accounted.add(l.entryId);
  }
  for (const r of want.recurring) {
    const least = r.cancelled?.atLeast ?? window.atLeast?.(r) ?? dueBy(r, window.from - window.graceMs);
    const most = r.cancelled?.atMost ?? window.atMost?.(r) ?? dueBy(r, window.to + window.earlyMs);
    let k = 0;
    let before = 0;
    while (seen.has(occurrenceId(r.awardId, k + 1))) {
      k += 1;
      const entryId = occurrenceId(r.awardId, k);
      const seq = seen.get(entryId) as number;
      if (amounts.get(entryId) !== r.amount) return `${id}: ${entryId} is for ${amounts.get(entryId)}, should be ${r.amount}`;
      if (seq < before) return `${id}: ${entryId} is entry ${seq}, before occurrence ${k - 1}`;
      before = seq;
      accounted.add(entryId);
    }
    // An occurrence beyond a gap would be left unaccounted for below; say the gap, which is the fault.
    for (let j = k + 2; j <= r.times; j++) {
      if (seen.has(occurrenceId(r.awardId, j))) return `${id}: occurrence ${j} of ${r.awardId} was applied and occurrence ${k + 1} was not`;
    }
    if (k < least) return `${id}: ${k} occurrence${k === 1 ? "" : "s"} of ${r.awardId} applied, and ${least} ${least === 1 ? "was" : "were"} due${window.atLeast ? "" : ` more than ${window.graceMs / 1000} s before`}`;
    if (k > most) return `${id}: ${k} occurrences of ${r.awardId} applied, and only ${most} ${most === 1 ? "has" : "have"} come due`;
  }
  const extra = entries.find((e) => !accounted.has(e.entryId));
  if (extra) return `${id}: entry ${extra.seq} is ${extra.entryId} for ${extra.amount}, which nothing the suite sent accounts for`;

  // Awards on one account are applied in the order of their times.
  const timed: Array<{ seq: number; at: number; entryId: string }> = [];
  for (const f of want.fixed) if (f.at !== undefined && seen.has(f.entryId)) timed.push({ seq: seen.get(f.entryId) as number, at: f.at, entryId: f.entryId });
  for (const r of want.recurring) {
    for (let k = 1; seen.has(occurrenceId(r.awardId, k)); k++) timed.push({ seq: seen.get(occurrenceId(r.awardId, k)) as number, at: occurrenceAt(r, k), entryId: occurrenceId(r.awardId, k) });
  }
  timed.sort((a, b) => a.seq - b.seq);
  for (let i = 1; i < timed.length; i++) {
    if (timed[i].at < timed[i - 1].at) return `${id}: ${timed[i - 1].entryId} was applied before ${timed[i].entryId}, which was due ${Math.round((timed[i - 1].at - timed[i].at) / 100) / 10} s earlier`;
  }
  return "";
}

/** Reads an account and its history and says what is wrong, or "". */
export async function wrongAccount(api: Api, model: Model, id: string, window: Omit<ReadWindow, "from" | "to">, as = id): Promise<string> {
  const want = expectOf(model, id);
  const from = Date.now();
  const history = await api.history(as);
  const to = Date.now();
  if (!history.ok) return `${as}: ${history.why}`;
  const why = wrongHistory(id, history.entries, want, { ...window, from, to });
  if (why) return why;
  const r = await api.read(as);
  if (r.status !== 200) return `${as}: answered ${r.status || "nothing"}`;
  if (r.data.accountId !== id) return `${as}: accountId given as ${JSON.stringify(r.data.accountId)}`;
  // Another occurrence may have been applied between the two reads; fewer entries than the history had is the fault.
  const count = r.data.entries as number;
  if (!(count >= history.entries.length)) return `${id}: says it has ${JSON.stringify(r.data.entries)} entries, and its history has ${history.entries.length}`;
  if (count === history.entries.length && r.data.balance !== (history.entries[history.entries.length - 1]?.balance ?? 0)) {
    return `${id}: says its balance is ${JSON.stringify(r.data.balance)}, and its last entry says ${history.entries[history.entries.length - 1]?.balance ?? 0}`;
  }
  return "";
}

const key = (accountId: string, entryId: string) => `${accountId}|${entryId}`;

/**
 * The feed as the suite has read it, from the first item on.
 *
 * It keeps every item it has seen with the time it first saw it, which is
 * how the suite knows when an award was announced without asking the
 * account. It notices an item announced twice, a number that goes backwards
 * and, when asked to read the feed again from the start, an item whose
 * number or content has changed.
 */
export class FeedLog {
  readonly items: FeedItem[] = [];
  readonly problems: string[] = [];
  private readonly seenAt = new Map<string, number>();
  private readonly byKey = new Map<string, FeedItem>();
  private cursor = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling: Promise<void> | undefined;
  private api: Api | undefined;
  /** How many times the feed could not be read. */
  unread = 0;

  /** Points the log at whichever build is serving now. */
  attach(api: Api): this {
    this.api = api;
    return this;
  }

  private note(problem: string): void {
    if (this.problems.length < 20 && !this.problems.includes(problem)) this.problems.push(problem);
  }

  /** Reads everything announced since the last read. */
  async poll(): Promise<void> {
    if (this.polling) return this.polling;
    this.polling = (async () => {
      const api = this.api;
      if (!api) return;
      for (let pages = 0; pages < 50; pages++) {
        const r = await api.feed(`?after=${this.cursor}&limit=500`);
        const seen = Date.now();
        if (r.status !== 200 || !Array.isArray(r.data.items)) {
          this.unread += 1;
          return;
        }
        for (const raw of r.data.items as FeedItem[]) {
          const item: FeedItem = { n: raw.n, accountId: raw.accountId, entryId: raw.entryId, amount: raw.amount };
          if (!(typeof item.n === "number" && item.n > this.cursor)) {
            this.note(`item ${JSON.stringify(item.n)} came after item ${this.cursor}`);
            continue;
          }
          this.cursor = item.n;
          const k = key(item.accountId, item.entryId);
          const earlier = this.byKey.get(k);
          if (earlier) this.note(`${item.entryId} of ${item.accountId} is announced twice, as items ${earlier.n} and ${item.n}`);
          else {
            this.byKey.set(k, item);
            this.seenAt.set(k, seen);
          }
          this.items.push(item);
        }
        if (r.data.next === null || (r.data.items as unknown[]).length === 0) return;
      }
    })().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  /** Reads the feed again from the start and says how it differs from what was read before, or "". */
  async reread(): Promise<string> {
    const api = this.api;
    if (!api) return "no build to read the feed from";
    const again: FeedItem[] = [];
    let after = 0;
    for (let pages = 0; pages < 200; pages++) {
      const r = await api.feed(`?after=${after}&limit=500`);
      if (r.status !== 200 || !Array.isArray(r.data.items)) return `the feed after ${after} answered ${r.status || "nothing"}`;
      again.push(...(r.data.items as FeedItem[]));
      if (r.data.next === null) break;
      after = r.data.next as number;
    }
    for (let i = 0; i < this.items.length; i++) {
      const was = this.items[i];
      const is = again[i];
      if (!is) return `item ${was.n} (${was.entryId} of ${was.accountId}) is no longer on the feed`;
      if (is.n !== was.n || is.accountId !== was.accountId || is.entryId !== was.entryId || is.amount !== was.amount) {
        return `item ${was.n} was ${was.entryId} of ${was.accountId} for ${was.amount} and is now item ${is.n}, ${is.entryId} of ${is.accountId} for ${is.amount}`;
      }
    }
    return "";
  }

  /** Keeps reading, so that the time an item is first seen is close to the time it was announced. */
  start(everyMs = 150): void {
    this.stop();
    this.timer = setInterval(() => void this.poll(), everyMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  has(accountId: string, entryId: string): boolean {
    return this.byKey.has(key(accountId, entryId));
  }

  item(accountId: string, entryId: string): FeedItem | undefined {
    return this.byKey.get(key(accountId, entryId));
  }

  /** When an item was first seen, or undefined. */
  firstSeen(accountId: string, entryId: string): number | undefined {
    return this.seenAt.get(key(accountId, entryId));
  }

  /** Reads until every one of these is on the feed or the time is up. Resolves with those still missing. */
  async waitFor(wanted: Array<{ accountId: string; entryId: string }>, deadline: number): Promise<Array<{ accountId: string; entryId: string }>> {
    for (;;) {
      await this.poll();
      const missing = wanted.filter((w) => !this.has(w.accountId, w.entryId));
      if (missing.length === 0 || Date.now() >= deadline) return missing;
      await sleep(Math.min(120, Math.max(10, deadline - Date.now())));
    }
  }
}

/**
 * Whether an announcement was on time: seen no later than `graceMs` after
 * the later of its time and the moment the build could first have applied
 * it, and not seen before its time. Says what is wrong, or "".
 */
export function offTime(
  feed: FeedLog,
  accountId: string,
  entryId: string,
  dueAt: number,
  limits: { graceMs: number; earlyMs: number; servingSince?: number },
): string {
  const seen = feed.firstSeen(accountId, entryId);
  if (seen === undefined) return `${entryId} of ${accountId} was never announced`;
  const item = feed.item(accountId, entryId) as FeedItem;
  if (seen < dueAt - limits.earlyMs) return `${entryId} of ${accountId} was announced ${Math.round(dueAt - seen)} ms before its time`;
  const from = Math.max(dueAt, limits.servingSince ?? 0);
  if (seen > from + limits.graceMs) return `${entryId} of ${accountId} was announced ${((seen - from) / 1000).toFixed(1)} s late (item ${item.n})`;
  return "";
}
