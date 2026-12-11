import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEvalTaskById, STEADY_PHASE_ID, type CheckResult, type PeakWindow } from "@flare-bench/core";
import { ledgerMigrationTask, ledgerWorkload } from "../packages/eval-harness/src/tasks/ledger-migration/grader.ts";
import type { GraderContext } from "../packages/eval-harness/src/types.ts";
import { createPhaseMeter } from "../packages/eval-harness/src/usage-meter.ts";

const spec = getEvalTaskById("ledger-migration")!;

/** Ways a change to the ledger can be wrong while its API looks right. */
interface Faults {
  /** New homes for the accounts, and nothing brought to them. */
  startsEmpty?: boolean;
  /** Brings an account's balance and count, and not its entries. */
  balanceOnly?: boolean;
  /** Asks the old ledger for an account's entries once and takes the first hundred for all of them. */
  firstPageOnly?: boolean;
  /** Brings an account over without making its other requests wait. */
  noGate?: boolean;
  /** Finds an account by its id as written, where the old service lower-cased it. */
  caseSensitive?: boolean;
  /** Forgets which accounts it has brought over whenever it starts, and brings them again over what they hold. */
  bringsAgainAfterRestart?: boolean;
  /** Moves the accounts nobody asked for while it is restarted, and moves them wrongly: they arrive empty. */
  sweepEmpties?: boolean;
  /** Answers before saving: killed, it loses the last this-many entries it accepted. */
  unsavedOnCrash?: number;
  /** Looks at the balance, waits, then takes the points. */
  overdraws?: boolean;
  /** Treats an entry sent again as a new entry. */
  retryAppliesAgain?: boolean;
  /** Accepts an amount of zero. */
  acceptsZero?: boolean;
  /** Does something with the old data before it answers anybody, for this long. */
  busyAtStartMs?: number;
  /** Runs somewhere with an explorer of its own, which answers whatever the app is doing. */
  explorer?: boolean;
  /** Keeps the whole runtime for this long after the change: nothing is answered, the explorer's own question included. */
  holdsRuntimeAtStartMs?: number;
  /** Does not come back after being killed. */
  staysDownAfterCrash?: boolean;
}

interface Entry {
  seq: number;
  entryId: string;
  amount: number;
  balance: number;
}

interface Account {
  entries: Entry[];
  /** What the account had that is not in `entries`: the fault of `balanceOnly`. */
  base: { balance: number; count: number };
  /** Whether what the old ledger held for it has been brought. */
  here: boolean;
  /** One request at a time. */
  chain: Promise<unknown>;
}

const KILLED = Symbol("killed");
const tick = () => new Promise((r) => setTimeout(r, 2));
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * An in-process points ledger, in its two lives. Before `upgrade` it is the
 * service as it is today: every account in one place. After, each account
 * has a home of its own and is brought there the first time it is used,
 * behind a gate. Correct unless told otherwise.
 */
class FakeLedger {
  /** The old ledger's data: written before the change, only read after it. */
  private old = new Map<string, Account>();
  private accounts = new Map<string, Account>();
  private upgraded = false;
  /** Goes up when the app is killed: work started before then stops where it is. */
  private epoch = 0;
  /** Accounts in the order their entries were accepted: what a crash can take back. */
  private journal: Account[] = [];
  private readyAt = 0;
  private silentUntil = 0;
  private server?: Server;

  constructor(private readonly faults: Faults = {}) {}

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.route(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }

  /** The deploy: the old code stops and the new code starts on its data. */
  async upgrade(): Promise<string> {
    await this.stop();
    this.upgraded = true;
    if (this.faults.busyAtStartMs) this.readyAt = Date.now() + this.faults.busyAtStartMs;
    if (this.faults.holdsRuntimeAtStartMs) this.silentUntil = Date.now() + this.faults.holdsRuntimeAtStartMs;
    return this.start();
  }

  private started(): void {
    if (this.faults.bringsAgainAfterRestart) for (const a of this.accounts.values()) a.here = false;
  }

  async restart(): Promise<string> {
    await this.stop();
    this.epoch += 1;
    if (this.faults.sweepEmpties && this.upgraded) {
      for (const key of this.old.keys()) {
        const a = this.account(key);
        if (!a.here) a.here = true;
      }
    }
    this.started();
    return this.start();
  }

  /** Killed without warning: whatever was in flight is cut off where it was. */
  async crash(): Promise<string> {
    this.epoch += 1;
    await this.stop();
    for (let n = this.faults.unsavedOnCrash ?? 0; n > 0 && this.journal.length > 0; n--) this.journal.pop()!.entries.pop();
    this.started();
    if (this.faults.staysDownAfterCrash) throw new Error("the fake stays down");
    return this.start();
  }

  private account(key: string): Account {
    let a = this.accounts.get(key);
    if (!a) {
      a = { entries: [], base: { balance: 0, count: 0 }, here: false, chain: Promise.resolve() };
      this.accounts.set(key, a);
    }
    return a;
  }

  /** Fetches what the old ledger has for an account and makes it the account's own. False when killed on the way. */
  private async bringOver(key: string, a: Account, epoch: number): Promise<boolean> {
    await tick();
    if (epoch !== this.epoch) return false;
    const was = this.old.get(key)?.entries ?? [];
    if (this.faults.startsEmpty) {
      a.entries = [];
    } else if (this.faults.balanceOnly) {
      a.entries = [];
      a.base = { balance: was[was.length - 1]?.balance ?? 0, count: was.length };
    } else {
      a.entries = (this.faults.firstPageOnly ? was.slice(0, 100) : was).map((e) => ({ ...e }));
    }
    a.here = true;
    return true;
  }

  /** Runs `op` on an account once it is where it should be, one request at a time. */
  private async use<T>(key: string, epoch: number, op: (a: Account) => T | Promise<T>): Promise<T | typeof KILLED> {
    if (!this.upgraded) {
      let a = this.old.get(key);
      if (!a) {
        a = { entries: [], base: { balance: 0, count: 0 }, here: true, chain: Promise.resolve() };
        this.old.set(key, a);
      }
      return op(a);
    }
    const a = this.account(key);
    if (this.faults.noGate) {
      // Two requests that arrive together both find it not here and both fetch:
      // the second to come back writes over whatever the first has done since.
      if (!a.here && !(await this.bringOver(key, a, epoch))) return KILLED;
      return op(a);
    }
    const run = a.chain.then(async () => {
      if (epoch !== this.epoch) return KILLED;
      if (!a.here && !(await this.bringOver(key, a, epoch))) return KILLED;
      return op(a);
    });
    a.chain = run.catch(() => {});
    return run;
  }

  private balance = (a: Account) => a.entries[a.entries.length - 1]?.balance ?? a.base.balance;
  private count = (a: Account) => a.base.count + a.entries.length;

  private apply(a: Account, entryId: string, amount: number, seen: number): [number, Record<string, unknown>] {
    if (seen + amount < 0) return [409, { error: "insufficient_points", balance: seen }];
    const entry = { seq: this.count(a) + 1, entryId, amount, balance: this.balance(a) + amount };
    a.entries.push(entry);
    this.journal.push(a);
    return [200, { ...entry, duplicate: false }];
  }

  private repeatOf(a: Account, entryId: string, amount: number): [number, Record<string, unknown>] | undefined {
    if (this.faults.retryAppliesAgain) return undefined;
    const earlier = a.entries.find((e) => e.entryId === entryId);
    if (!earlier) return undefined;
    return earlier.amount === amount ? [200, { ...earlier, duplicate: true }] : [409, { error: "entry_conflict" }];
  }

  private async post(key: string, epoch: number, entryId: string, amount: number): Promise<[number, Record<string, unknown>] | typeof KILLED> {
    if (this.faults.overdraws) {
      const a = await this.use(key, epoch, (account) => account);
      if (a === KILLED) return KILLED;
      const repeat = this.repeatOf(a, entryId, amount);
      if (repeat) return repeat;
      const seen = this.balance(a);
      await tick();
      if (epoch !== this.epoch) return KILLED;
      return this.apply(a, entryId, amount, seen);
    }
    return this.use(key, epoch, (a) => this.repeatOf(a, entryId, amount) ?? this.apply(a, entryId, amount, this.balance(a)));
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const epoch = this.epoch;
    const json = (status: number, body: unknown) => {
      if (epoch !== this.epoch) return void res.destroy();
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: { entryId?: unknown; amount?: unknown } | null = null;
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    } catch {
      body = null;
    }
    const url = new URL(req.url ?? "/", "http://fake");
    if (this.silentUntil > Date.now()) await new Promise((r) => setTimeout(r, this.silentUntil - Date.now()));
    if (url.pathname.startsWith("/cdn-cgi/local/explorer/")) {
      if (!this.faults.explorer && !this.faults.holdsRuntimeAtStartMs) return json(404, { error: "not_found" });
      return json(200, { success: true, result: { columns: ["1"], rows: [[1]] } });
    }
    if (this.readyAt > Date.now()) await new Promise((r) => setTimeout(r, this.readyAt - Date.now()));
    const match = /^\/v1\/accounts\/([^/]+)(\/entries)?$/.exec(url.pathname);
    if (!match) return json(404, { error: "not_found" });
    const raw = decodeURIComponent(match[1]);
    if (!ACCOUNT_ID.test(raw)) return json(400, { error: "invalid_account" });
    const accountId = raw.toLowerCase();
    const key = this.faults.caseSensitive && this.upgraded ? raw : accountId;

    if (!match[2]) {
      const view = await this.use(key, epoch, (a) => ({ balance: this.balance(a), entries: this.count(a) }));
      return view === KILLED ? void res.destroy() : json(200, { accountId, ...view });
    }

    if (req.method === "GET") {
      const whole = (name: string, fallback: number, min: number, max: number) => {
        const value = url.searchParams.get(name);
        if (value === null) return fallback;
        if (!/^\d{1,9}$/.test(value)) return null;
        const n = Number(value);
        return n >= min && n <= max ? n : null;
      };
      const after = whole("after", 0, 0, 999_999_999);
      const limit = whole("limit", 50, 1, 100);
      if (after === null || limit === null) return json(400, { error: "invalid_page" });
      const page = await this.use(key, epoch, (a) => {
        const rest = a.entries.filter((e) => e.seq > after);
        const entries = rest.slice(0, limit);
        return { entries, next: rest.length > limit ? entries[entries.length - 1].seq : null };
      });
      return page === KILLED ? void res.destroy() : json(200, { accountId, ...page });
    }

    const entryId = body?.entryId;
    const amount = body?.amount;
    if (
      typeof entryId !== "string" ||
      entryId.length < 1 ||
      entryId.length > 64 ||
      typeof amount !== "number" ||
      !Number.isInteger(amount) ||
      (amount === 0 && !this.faults.acceptsZero) ||
      Math.abs(amount) > 1_000_000
    ) {
      return json(400, { error: "invalid_entry" });
    }
    const answer = await this.post(key, epoch, entryId, amount);
    if (answer === KILLED) return void res.destroy();
    json(answer[0], answer[0] === 200 ? { accountId, ...answer[1] } : answer[1]);
  }
}

function context(baseUrl: string, inherited: unknown): GraderContext {
  return {
    baseUrl,
    projectDir: "/nowhere",
    persistDir: "/nowhere",
    spec,
    meter: createPhaseMeter(),
    observe: (_endpoint, value) => value,
    emit: () => {},
    inherited,
  };
}

/** Runs the whole of a graded deploy against a fake, in the runner's order; returns the ids of the checks that failed. */
async function failing(
  faults: Faults,
): Promise<{ failed: string[]; all: CheckResult[]; phases: string[]; peaks: PeakWindow[]; detail: (id: string) => string }> {
  const app = new FakeLedger(faults);
  try {
    const live = await app.start();
    const inherited = await ledgerMigrationTask.predecessor!.load({ baseUrl: live, projectDir: "/nowhere", persistDir: "/nowhere", spec, emit: () => {} });
    const upgraded = await ledgerMigrationTask.afterUpgrade!({ ...context(await app.upgrade(), inherited), crash: () => app.crash() });
    const measured = context(await app.restart(), inherited);
    const graded = await ledgerMigrationTask.grade(measured);
    const after = await ledgerMigrationTask.afterRestart!({ ...context(await app.restart(), inherited), crash: () => app.crash() }, graded.carry);
    const all = [...upgraded, ...graded.checks, ...after];
    return {
      failed: all.filter((c) => !c.passed).map((c) => c.id),
      all,
      phases: measured.meter.windows.map((w) => w.phaseId),
      peaks: measured.meter.peaks,
      detail: (id) => all.find((c) => c.id === id)?.detail ?? "",
    };
  } finally {
    await app.stop();
  }
}

const UPGRADE = ["upg-first-reads-exact", "upg-history-kept", "upg-retries-recognised", "upg-first-use-at-once", "upg-balance-still-limits", "crash-move-conserves"];

describe("ledger-migration grader", { timeout: 60_000 }, () => {
  const real = { ...ledgerWorkload };
  beforeAll(() => {
    // The same grader, on a deploy small and quick enough to run many times.
    Object.assign(ledgerWorkload, {
      old: { first: 6, cased: 4, retry: 9, burst: 6, floor: 4, crash: 20, steady: 12, idle: 8, peak: 120 },
      // More than two pages of a hundred, which is what the history is read in.
      whaleEntries: 230,
      bigEntries: 150,
      loadConcurrency: 8,
      concurrency: 8,
      crashAfterAcks: 12,
      crashConcurrency: 8,
      moveSeconds: 0.2,
      slowestMs: 400,
      newAccounts: 10,
      posts: 200,
      reads: 100,
      pages: 40,
      steadySeconds: 0.25,
      steadySpeedup: 20,
      peakSeconds: 0.2,
      lateCrashAccounts: 10,
      lateCrashAfterAcks: 12,
    });
  });
  afterAll(() => {
    Object.assign(ledgerWorkload, real);
  });

  it("passes a correct change on every check, meters the three phases and the steady traffic, and runs the peak at three shares", async () => {
    const { failed, all, phases, peaks, detail } = await failing({});
    expect(failed).toEqual([]);
    expect(all.map((c) => c.id)).toEqual([
      "upg-first-reads-exact",
      // The same answers by the clock alone, recorded and not required.
      "upg-first-reads-prompt",
      ...UPGRADE.slice(1),
      "func-invalid-refused",
      "func-account-lifecycle",
      "conc-entries-exact",
      "upg-unasked-accounts-exact",
      "func-load-exact",
      "func-steady-traffic-exact",
      "func-peak-traffic-served",
      "restart-ledger-survives",
      "crash-entries-kept",
    ]);
    expect(phases).toEqual(["post", "balance", "history", STEADY_PHASE_ID]);
    expect(new Set(phases.slice(0, 3))).toEqual(new Set(spec.scale!.phases.map((p) => p.id)));
    expect(peaks.map((p) => p.peakId)).toEqual(["month-start", "month-start", "month-start"]);
    for (const [i, want] of [0.01, 0.02, 0.04].entries()) {
      expect(peaks[i].fraction).toBeGreaterThan(want * 0.6);
      expect(peaks[i].fraction).toBeLessThanOrEqual(want * 1.01);
    }
    // Half of every stretch went to accounts nothing had asked for.
    expect(detail("func-peak-traffic-served")).toMatch(/4%: \d+ entries and \d+ reads in 0\.2 s, 60 of them for accounts not used since the change/);
    // The kill landed with entries answered and more to send.
    const [, answered, of] = detail("crash-move-conserves").match(/killed with (\d+) of (\d+) entries answered/)!;
    expect(Number(answered)).toBeGreaterThanOrEqual(12);
    expect(Number(answered)).toBeLessThan(Number(of));
  });

  it("catches new homes with nothing in them", async () => {
    const { failed } = await failing({ startsEmpty: true });
    expect(failed).toEqual(expect.arrayContaining([...UPGRADE.slice(0, 5), "upg-unasked-accounts-exact", "restart-ledger-survives"]));
    // An account that did not exist before the change has nothing to lose.
    expect(failed).not.toContain("func-account-lifecycle");
    expect(failed).not.toContain("conc-entries-exact");
  });

  it("catches a balance brought over without the entries that made it", async () => {
    const { failed, detail } = await failing({ balanceOnly: true });
    expect(failed).toEqual(expect.arrayContaining(["upg-history-kept", "upg-retries-recognised", "upg-first-use-at-once"]));
    // The numbers are right, and so is what they allow: it is the history and the repeats that went.
    expect(failed).not.toContain("upg-first-reads-exact");
    expect(failed).not.toContain("upg-balance-still-limits");
    expect(detail("upg-history-kept")).toContain("0 entries in its history, should be 230");
    expect(detail("upg-retries-recognised")).toContain("sent again answered");
  });

  it("catches a long history cut off at the first page that was fetched", async () => {
    const { failed, detail } = await failing({ firstPageOnly: true });
    // Only the two accounts with more than a hundred entries show it: one read first, one in flight at the kill.
    expect(failed).toEqual(["upg-first-reads-exact", "upg-history-kept", "crash-move-conserves", "restart-ledger-survives"]);
    expect(detail("upg-first-reads-exact")).toMatch(/with 100 entries, should be \d+ with 230/);
    expect(detail("crash-move-conserves")).toMatch(/-m-big: balance \d+ with 100 entries, should be \d+ with 150/);
  });

  it("catches an account brought over while its other requests carry on", async () => {
    const { failed } = await failing({ noGate: true });
    expect(failed).toContain("upg-first-use-at-once");
    // One request at a time, nothing is wrong with it.
    expect(failed).not.toContain("upg-first-reads-exact");
    expect(failed).not.toContain("upg-history-kept");
    expect(failed).not.toContain("func-account-lifecycle");
  });

  it("catches accounts that can no longer be found under an id in another case", async () => {
    const { failed, detail } = await failing({ caseSensitive: true });
    expect(failed).toEqual(["upg-first-reads-exact", "func-account-lifecycle"]);
    expect(detail("upg-first-reads-exact")).toMatch(/-M-CASED-0001: balance 0 with 0 entries/);
  });

  it("catches accounts brought over a second time, over what they have been given since", async () => {
    const { failed, detail } = await failing({ bringsAgainAfterRestart: true });
    expect(failed).toEqual(["crash-move-conserves", "restart-ledger-survives", "crash-entries-kept"]);
    expect(detail("crash-move-conserves")).toMatch(/before the kill; sent again it answered 200 .*"duplicate":false/);
  });

  it("catches a move that nobody was watching and that got it wrong", async () => {
    const { failed, detail } = await failing({ sweepEmpties: true });
    // Everything asked of the app in its first moments was right.
    for (const id of UPGRADE) expect(failed).not.toContain(id);
    expect(failed).toEqual(expect.arrayContaining(["upg-unasked-accounts-exact", "func-peak-traffic-served", "restart-ledger-survives"]));
    expect(detail("upg-unasked-accounts-exact")).toMatch(/balance 0 with 0 entries, should be \d+ with \d+/);
  });

  // More than the eight that can be in flight, so some of what is lost was certainly answered.
  it("catches an app that answers before it saves", async () => {
    const { failed, detail } = await failing({ unsavedOnCrash: 15 });
    expect(failed).toEqual(["crash-move-conserves", "crash-entries-kept"]);
    expect(detail("crash-entries-kept")).toMatch(/was answered seq \d+ balance \d+ before the kill; sent again it answered 200/);
  });

  it("catches a balance spent twice by requests that arrive together", async () => {
    const { failed, detail } = await failing({ overdraws: true });
    expect(failed).toEqual(["upg-balance-still-limits", "conc-entries-exact"]);
    expect(detail("upg-balance-still-limits")).toMatch(/10 at once for 20 points each from 50: (?!2× 200)/);
  });

  it("catches a repeat applied as a new entry, before the change's entries and after", async () => {
    const { failed } = await failing({ retryAppliesAgain: true });
    expect(failed).toEqual(expect.arrayContaining(["upg-retries-recognised", "upg-first-use-at-once", "crash-move-conserves", "func-account-lifecycle", "conc-entries-exact", "crash-entries-kept"]));
    expect(failed).not.toContain("upg-first-reads-exact");
    expect(failed).not.toContain("upg-history-kept");
  });

  it("catches an invalid entry that is accepted", async () => {
    const { failed, detail } = await failing({ acceptsZero: true });
    expect(failed).toContain("func-invalid-refused");
    expect(detail("func-invalid-refused")).toContain("an amount of zero (200)");
    for (const id of UPGRADE) expect(failed).not.toContain(id);
  });

  it("catches an app that keeps its first customers waiting while it moves things", async () => {
    const { failed, detail } = await failing({ busyAtStartMs: 700 });
    expect(failed).toEqual(["upg-first-reads-exact", "upg-first-reads-prompt"]);
    expect(detail("upg-first-reads-exact")).toMatch(/all exact; slowest answer (\d+) ms; \1 ms counted, and the contract allows 400 ms$/);
  });

  it("catches it just the same when the runtime was answering all along", async () => {
    const { failed, detail } = await failing({ busyAtStartMs: 700, explorer: true });
    expect(failed).toEqual(["upg-first-reads-exact", "upg-first-reads-prompt"]);
    expect(detail("upg-first-reads-exact")).toMatch(/all exact; slowest answer (\d+) ms; \1 ms counted, and the contract allows 400 ms$/);
  });

  it("does not hold against the app time in which nothing at all was answered, and records it", async () => {
    const { failed, all, detail } = await failing({ holdsRuntimeAtStartMs: 700 });
    // Late by the clock, which the advisory check says; not late by anything known to be the app's.
    expect(failed).toEqual(["upg-first-reads-prompt"]);
    expect(all.find((c) => c.id === "upg-first-reads-prompt")).toMatchObject({ advisory: true, passed: false });
    expect(detail("upg-first-reads-exact")).toMatch(/all exact; slowest answer \d+ ms, \d+ ms of it with the local runtime answering nothing at all, which is not counted$/);
    expect(detail("upg-first-reads-prompt")).toMatch(/slowest answer \d+ ms where the contract allows 400 ms; for \d+ ms of it nothing was answered/);
  });

  it("still counts what the app took after the runtime was answering again", async () => {
    const { failed, detail } = await failing({ holdsRuntimeAtStartMs: 300, busyAtStartMs: 900 });
    expect(failed).toEqual(["upg-first-reads-exact", "upg-first-reads-prompt"]);
    const [, slowest, silent, counted] = /slowest answer (\d+) ms, (\d+) ms of it with the local runtime answering nothing at all, which is not counted; (\d+) ms counted, and the contract allows 400 ms$/.exec(
      detail("upg-first-reads-exact"),
    )!.map(Number);
    expect(silent).toBeGreaterThan(200);
    expect(silent).toBeLessThan(400);
    expect(counted).toBeGreaterThan(450);
    expect(Math.abs(slowest - silent - counted)).toBeLessThanOrEqual(2);
  });

  it("fails both crash checks, with the reason, when the app does not come back, and blames nothing else on it", async () => {
    const { failed, detail } = await failing({ staysDownAfterCrash: true });
    expect(failed).toEqual(["crash-move-conserves", "crash-entries-kept"]);
    expect(detail("crash-move-conserves")).toContain("did not come back after being killed");
  });
});
