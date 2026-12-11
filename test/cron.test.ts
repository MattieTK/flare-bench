import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeCron,
  emptyCronRecord,
  minuteStart,
  nextCronTime,
  parseBuildOutput,
  parseCron,
  type CronSchedule,
  type ScheduledTrigger,
} from "@flare-bench/core";
import { explorerDispatch, scheduledTriggers, startCronClock } from "../packages/eval-harness/src/cron-clock.ts";

const at = (iso: string) => Date.parse(`${iso}Z`);

function schedule(expr: string): CronSchedule {
  const parsed = parseCron(expr);
  if (!parsed.ok) throw new Error(`${expr}: ${parsed.error}`);
  return parsed.schedule;
}

const error = (expr: string) => {
  const parsed = parseCron(expr);
  return parsed.ok ? null : parsed.error;
};

describe("cron expressions, as Cron Triggers read them", () => {
  it("fires every minute for five stars, at any second of the minute", () => {
    const s = schedule("* * * * *");
    expect(s.matches(at("2026-12-10T09:31:00"))).toBe(true);
    expect(s.matches(at("2026-12-10T09:31:59.999"))).toBe(true);
    expect(s.expr).toBe("* * * * *");
  });

  it("reads steps, lists and ranges", () => {
    const tens = schedule("*/10 * * * *");
    expect([0, 10, 20, 30, 40, 50].every((m) => tens.matches(at(`2026-12-10T09:${String(m).padStart(2, "0")}:00`)))).toBe(true);
    expect(tens.matches(at("2026-12-10T09:05:00"))).toBe(false);

    const office = schedule("15,45 9-17 * * *");
    expect(office.matches(at("2026-12-10T09:15:00"))).toBe(true);
    expect(office.matches(at("2026-12-10T17:45:00"))).toBe(true);
    expect(office.matches(at("2026-12-10T18:15:00"))).toBe(false);
    expect(office.matches(at("2026-12-10T09:30:00"))).toBe(false);

    const stepped = schedule("0 2-10/4 * * *");
    expect([2, 6, 10].map((h) => stepped.matches(at(`2026-12-10T${String(h).padStart(2, "0")}:00:00`)))).toEqual([true, true, true]);
    expect(stepped.matches(at("2026-12-10T04:00:00"))).toBe(false);

    // A value with a step runs from the value to the end of the field.
    const from = schedule("50/5 * * * *");
    expect(from.matches(at("2026-12-10T09:50:00"))).toBe(true);
    expect(from.matches(at("2026-12-10T09:55:00"))).toBe(true);
    expect(from.matches(at("2026-12-10T09:45:00"))).toBe(false);
  });

  it("is in UTC", () => {
    const nightly = schedule("0 3 * * *");
    expect(nightly.matches(Date.UTC(2026, 11, 10, 3, 0))).toBe(true);
    expect(nightly.matches(Date.UTC(2026, 11, 10, 4, 0))).toBe(false);
  });

  it("counts the days of the week from 1 for Sunday to 7 for Saturday", () => {
    // 6 December 2026 is a Sunday.
    const sunday = schedule("0 0 * * 1");
    expect(sunday.matches(at("2026-12-06T00:00:00"))).toBe(true);
    expect(sunday.matches(at("2026-12-07T00:00:00"))).toBe(false);
    const saturday = schedule("0 0 * * 7");
    expect(saturday.matches(at("2026-12-12T00:00:00"))).toBe(true);
    expect(error("0 0 * * 0")).toMatch(/outside 1 to 7/);
    expect(error("0 0 * * 8")).toMatch(/outside 1 to 7/);
  });

  it("takes three-letter names for days and months, in any case", () => {
    const weekdays = schedule("0 9 * * MON-FRI");
    expect(weekdays.matches(at("2026-12-07T09:00:00"))).toBe(true); // Monday
    expect(weekdays.matches(at("2026-12-11T09:00:00"))).toBe(true); // Friday
    expect(weekdays.matches(at("2026-12-06T09:00:00"))).toBe(false); // Sunday
    expect(weekdays.matches(at("2026-12-12T09:00:00"))).toBe(false); // Saturday
    const quarters = schedule("0 0 1 jan,Apr,JUL,oct *");
    expect(quarters.matches(at("2027-01-01T00:00:00"))).toBe(true);
    expect(quarters.matches(at("2027-04-01T00:00:00"))).toBe(true);
    expect(quarters.matches(at("2027-02-01T00:00:00"))).toBe(false);
    expect(error("0 0 * foo *")).toMatch(/not a value for the month/);
  });

  it("knows the last day of a month, leap years included", () => {
    const last = schedule("59 23 L * *");
    expect(last.matches(at("2027-02-28T23:59:00"))).toBe(true);
    expect(last.matches(at("2028-02-28T23:59:00"))).toBe(false);
    expect(last.matches(at("2028-02-29T23:59:00"))).toBe(true);
    expect(last.matches(at("2026-12-31T23:59:00"))).toBe(true);
    expect(last.matches(at("2026-12-30T23:59:00"))).toBe(false);
  });

  it("knows the last weekday of a month and the weekday nearest a date", () => {
    // 31 January 2027 is a Sunday, so the last weekday is Friday the 29th.
    const lastWeekday = schedule("0 0 LW * *");
    expect(lastWeekday.matches(at("2027-01-29T00:00:00"))).toBe(true);
    expect(lastWeekday.matches(at("2027-01-31T00:00:00"))).toBe(false);
    expect(lastWeekday.matches(at("2026-12-31T00:00:00"))).toBe(true); // a Thursday

    // 15 August 2026 is a Saturday: the nearest weekday is Friday the 14th.
    const mid = schedule("0 0 15W * *");
    expect(mid.matches(at("2026-08-14T00:00:00"))).toBe(true);
    expect(mid.matches(at("2026-08-15T00:00:00"))).toBe(false);
    expect(mid.matches(at("2026-12-15T00:00:00"))).toBe(true); // a Tuesday: itself

    // 1 August 2026 is a Saturday, and the nearest weekday in the same month is Monday the 3rd.
    const first = schedule("0 0 1W * *");
    expect(first.matches(at("2026-08-03T00:00:00"))).toBe(true);
    expect(first.matches(at("2026-07-31T00:00:00"))).toBe(false);
    // 1 November 2026 is a Sunday: Monday the 2nd.
    expect(first.matches(at("2026-11-02T00:00:00"))).toBe(true);

    // 31 May 2026 is a Sunday, and the nearest weekday in May is Friday the 29th.
    const end = schedule("0 0 31W * *");
    expect(end.matches(at("2026-05-29T00:00:00"))).toBe(true);
    expect(end.matches(at("2026-06-01T00:00:00"))).toBe(false);
  });

  it("knows the last and the nth of a weekday in a month", () => {
    // The Fridays of December 2026 are the 4th, 11th, 18th and 25th.
    const lastFriday = schedule("0 0 * * 6L");
    expect(lastFriday.matches(at("2026-12-25T00:00:00"))).toBe(true);
    expect(lastFriday.matches(at("2026-12-18T00:00:00"))).toBe(false);
    expect(schedule("0 0 * * friL").matches(at("2026-12-25T00:00:00"))).toBe(true);

    const second = schedule("0 0 * * 6#2");
    expect(second.matches(at("2026-12-11T00:00:00"))).toBe(true);
    expect(second.matches(at("2026-12-04T00:00:00"))).toBe(false);
    expect(second.matches(at("2026-12-18T00:00:00"))).toBe(false);
    expect(error("0 0 * * 6#6")).toMatch(/count from 1 to 5/);
  });

  it("fires on either when both the day of the month and the day of the week are restricted", () => {
    const either = schedule("0 0 13 * 6");
    expect(either.matches(at("2026-12-13T00:00:00"))).toBe(true); // the 13th, a Sunday
    expect(either.matches(at("2026-12-11T00:00:00"))).toBe(true); // a Friday
    expect(either.matches(at("2026-12-10T00:00:00"))).toBe(false);
    // A question mark is "any", as a star is.
    expect(schedule("0 0 13 * ?").matches(at("2026-12-11T00:00:00"))).toBe(false);
  });

  it("says why an expression is not understood, and never guesses", () => {
    expect(error("* * * *")).toMatch(/five fields and "\* \* \* \*" has 4/);
    expect(error("0 * * * * *")).toMatch(/has 6/);
    expect(error("")).toMatch(/has 0/);
    expect(error("60 * * * *")).toMatch(/outside 0 to 59/);
    expect(error("* 24 * * *")).toMatch(/outside 0 to 23/);
    expect(error("* * 0 * *")).toMatch(/outside 1 to 31/);
    expect(error("* * * 13 *")).toMatch(/outside 1 to 12/);
    expect(error("*/0 * * * *")).toMatch(/step/);
    expect(error("5-1 * * * *")).toMatch(/outside 0 to 59/);
    expect(error("@daily")).toMatch(/five fields/);
    expect(error("a * * * *")).toMatch(/not a value for the minute/);
    expect(error("1-2-3 * * * *")).toMatch(/not understood/);
  });

  it("finds the next minute a schedule fires in", () => {
    expect(nextCronTime(schedule("* * * * *"), at("2026-12-10T09:31:20"))).toBe(at("2026-12-10T09:32:00"));
    // Strictly after: a time on the minute is not its own next.
    expect(nextCronTime(schedule("* * * * *"), at("2026-12-10T09:31:00"))).toBe(at("2026-12-10T09:32:00"));
    expect(nextCronTime(schedule("*/10 * * * *"), at("2026-12-10T09:31:20"))).toBe(at("2026-12-10T09:40:00"));
    expect(nextCronTime(schedule("0 3 * * *"), at("2026-12-10T09:31:20"))).toBe(at("2026-12-11T03:00:00"));
    expect(nextCronTime(schedule("0 0 29 2 *"), at("2026-12-10T00:00:00"), 60 * 24 * 500)).toBe(at("2028-02-29T00:00:00"));
    // The 31st of February never comes.
    expect(nextCronTime(schedule("0 0 31 2 *"), at("2026-12-10T00:00:00"))).toBeNull();
    expect(minuteStart(at("2026-12-10T09:31:59.999"))).toBe(at("2026-12-10T09:31:00"));
  });
});

describe("the triggers a build declares", () => {
  const built = parseBuildOutput({
    rootConfig: { buildContext: { mode: "production", isPreview: false } },
    workers: [
      {
        dir: "default",
        config: {
          name: "orders",
          triggers: [
            { type: "scheduled", schedule: "0 3 * * *" },
            { type: "queue", name: "orders-queue" },
            { type: "scheduled", schedule: "*/5 * * * *" },
            { type: "scheduled" },
          ],
        },
      },
      { dir: "sweeper", config: { name: "sweeper", triggers: [{ type: "scheduled", schedule: "* * * * *" }] } },
    ],
  });

  it("are its scheduled triggers, by Worker, and nothing else", () => {
    expect(scheduledTriggers(built)).toEqual([
      { worker: "orders", cron: "0 3 * * *" },
      { worker: "orders", cron: "*/5 * * * *" },
      { worker: "sweeper", cron: "* * * * *" },
    ]);
  });
});

/** A clock whose time is moved by the test: `tick()` takes it to the next thing the cron clock is waiting for. */
function fakeTime(start: number) {
  let now = start;
  let waiting: { until: number; resolve: () => void } | null = null;
  return {
    now: () => now,
    wait: (until: number, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        waiting = { until, resolve };
        signal.addEventListener(
          "abort",
          () => {
            waiting = null;
            resolve();
          },
          { once: true },
        );
      }),
    /** Moves time to what is being waited for, and lets everything that follows from it run. */
    async tick(): Promise<number> {
      for (let i = 0; i < 20 && !waiting; i += 1) await new Promise((r) => setImmediate(r));
      if (!waiting) throw new Error("nothing is waiting");
      const { until, resolve } = waiting;
      waiting = null;
      now = until;
      resolve();
      for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
      return until;
    },
    isWaiting: () => waiting !== null,
  };
}

describe("the cron clock", () => {
  const triggers: ScheduledTrigger[] = [
    { worker: "app", cron: "* * * * *" },
    { worker: "app", cron: "*/2 * * * *" },
  ];

  it("fires each trigger at the start of every minute it matches, with that minute as the scheduled time", async () => {
    const time = fakeTime(at("2026-12-10T09:30:20"));
    const calls: Array<{ cron: string; scheduledTime: number }> = [];
    const clock = startCronClock({
      triggers,
      dispatch: async (t, scheduledTime) => {
        calls.push({ cron: t.cron, scheduledTime });
        return { ok: true, outcome: "ok" };
      },
      now: time.now,
      wait: time.wait,
    });
    expect(calls).toEqual([]); // nothing on starting: the minute has not turned

    expect(await time.tick()).toBe(at("2026-12-10T09:31:00"));
    expect(calls).toEqual([{ cron: "* * * * *", scheduledTime: at("2026-12-10T09:31:00") }]);

    await time.tick();
    expect(calls.slice(1)).toEqual([
      { cron: "* * * * *", scheduledTime: at("2026-12-10T09:32:00") },
      { cron: "*/2 * * * *", scheduledTime: at("2026-12-10T09:32:00") },
    ]);

    await clock.stop();
    expect(clock.fires().map((f) => [f.cron, f.ok])).toEqual([
      ["* * * * *", true],
      ["* * * * *", true],
      ["*/2 * * * *", true],
    ]);
    expect(time.isWaiting()).toBe(false);
  });

  it("keeps a count for its caller, with what failed and what it could not read", async () => {
    const time = fakeTime(at("2026-12-10T09:30:20"));
    const record = emptyCronRecord();
    const lines: string[] = [];
    const clock = startCronClock({
      triggers: [...triggers, { worker: "app", cron: "every minute" }],
      dispatch: async (t) => (t.cron === "*/2 * * * *" ? { ok: false, outcome: "exception" } : { ok: true, outcome: "ok" }),
      record,
      onLog: (line) => lines.push(line),
      now: time.now,
      wait: time.wait,
    });
    await time.tick();
    await time.tick();
    await clock.stop();
    expect(record.triggers).toHaveLength(3);
    expect(record.notUnderstood).toEqual([{ worker: "app", cron: "every minute", error: expect.stringMatching(/five fields/) }]);
    expect(record.fired).toBe(3);
    expect(record.failed).toBe(1);
    expect(lines[0]).toBe('Cron trigger "* * * * *" on app: next at 09:31 UTC, in 40 s.');
    expect(lines).toContain('Fired cron trigger "*/2 * * * *" on app for 09:32 UTC: exception.');
    expect(lines.some((l) => l.includes('"every minute" on app is not understood and will not be fired'))).toBe(true);
    expect(describeCron(record)).toBe(
      "Cron triggers `* * * * *`, `*/2 * * * *`, `every minute`: fired 3 times; 1 did not end ok (exception); never fired, because not understood: `every minute` (a cron expression has five fields and \"every minute\" has 2).",
    );
  });

  it("adds to the same record when the build is served again", async () => {
    const record = emptyCronRecord();
    for (let serving = 0; serving < 2; serving += 1) {
      const time = fakeTime(at("2026-12-10T09:30:20"));
      const clock = startCronClock({
        triggers: [triggers[0]],
        dispatch: async () => ({ ok: true, outcome: "ok" }),
        record,
        now: time.now,
        wait: time.wait,
      });
      await time.tick();
      await clock.stop();
    }
    expect(record).toEqual({ triggers: [triggers[0]], notUnderstood: [], fired: 2, failed: 0, failures: [] });
    expect(describeCron(record)).toBe("Cron triggers `* * * * *`: fired 2 times.");
    expect(describeCron(emptyCronRecord())).toBe("No cron triggers.");
  });

  it("fires nothing after it is stopped, and waits for nothing when there is nothing to fire", async () => {
    const time = fakeTime(at("2026-12-10T09:30:20"));
    let calls = 0;
    const clock = startCronClock({
      triggers: [triggers[0]],
      dispatch: async () => {
        calls += 1;
        return { ok: true, outcome: "ok" };
      },
      now: time.now,
      wait: time.wait,
    });
    await clock.stop();
    expect(calls).toBe(0);

    const idle = fakeTime(at("2026-12-10T09:30:20"));
    const none = startCronClock({ triggers: [], dispatch: async () => ({ ok: true, outcome: "ok" }), now: idle.now, wait: idle.wait });
    await new Promise((r) => setImmediate(r));
    expect(idle.isWaiting()).toBe(false);
    await none.stop();

    const unreadable = fakeTime(at("2026-12-10T09:30:20"));
    const bad = startCronClock({
      triggers: [{ worker: "app", cron: "nonsense" }],
      dispatch: async () => ({ ok: true, outcome: "ok" }),
      now: unreadable.now,
      wait: unreadable.wait,
    });
    await new Promise((r) => setImmediate(r));
    expect(unreadable.isWaiting()).toBe(false);
    await bad.stop();
  });

  it("does not wait for a handler that is still running when the next minute comes", async () => {
    const time = fakeTime(at("2026-12-10T09:30:20"));
    const release: Array<() => void> = [];
    let started = 0;
    const clock = startCronClock({
      triggers: [triggers[0]],
      dispatch: () =>
        new Promise((resolve) => {
          started += 1;
          release.push(() => resolve({ ok: true, outcome: "ok" }));
        }),
      now: time.now,
      wait: time.wait,
    });
    await time.tick();
    await time.tick();
    expect(started).toBe(2);
    expect(clock.fires()).toEqual([]); // neither has finished
    for (const done of release) done();
    await clock.stop();
    expect(clock.fires()).toHaveLength(2);
  });
});

describe("asking the local runtime for a scheduled invocation", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  async function explorer(reply: (worker: string | null) => { status: number; body: unknown }) {
    const seen: Array<{ method: string; path: string; worker: string | null; body: unknown }> = [];
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://x");
        const worker = url.searchParams.get("worker");
        seen.push({ method: req.method ?? "", path: url.pathname, worker, body: JSON.parse(raw || "null") });
        const r = reply(worker);
        res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
  }

  it("posts the expression and the scheduled time for the named Worker", async () => {
    const { baseUrl, seen } = await explorer(() => ({
      status: 200,
      body: { success: true, errors: [], messages: [], result: { outcome: "ok", noRetry: false } },
    }));
    const result = await explorerDispatch(`${baseUrl}/`)({ worker: "points awards", cron: "*/5 * * * *" }, 1_796_894_400_000);
    expect(result).toEqual({ ok: true, outcome: "ok" });
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/cdn-cgi/local/explorer/api/local/scheduled",
        worker: "points awards",
        body: { cron: "*/5 * * * *", scheduled_time: 1_796_894_400_000 },
      },
    ]);
  });

  it("reports a handler that threw, a Worker the runtime does not have, and a server that is gone", async () => {
    const { baseUrl } = await explorer((worker) =>
      worker === "gone"
        ? { status: 404, body: { success: false, errors: [{ code: 10000, message: 'Worker "gone" is not registered.' }], result: null } }
        : { status: 200, body: { success: true, errors: [], result: { outcome: "exception", noRetry: false } } },
    );
    const dispatch = explorerDispatch(baseUrl);
    expect(await dispatch({ worker: "app", cron: "* * * * *" }, 0)).toEqual({ ok: false, outcome: "exception" });
    expect(await dispatch({ worker: "gone", cron: "* * * * *" }, 0)).toEqual({ ok: false, outcome: 'Worker "gone" is not registered.' });
    const nowhere = await explorerDispatch("http://127.0.0.1:1")({ worker: "app", cron: "* * * * *" }, 0);
    expect(nowhere.ok).toBe(false);
    expect(nowhere.outcome.length).toBeGreaterThan(0);
  });
});
