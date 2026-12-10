import {
  minuteStart,
  nextCronTime,
  parseCron,
  type BuiltConfig,
  type CronFire,
  type CronRecord,
  type CronSchedule,
  type ScheduledTrigger,
} from "@flare-bench/core";

/**
 * The platform's clock, for a build served locally.
 *
 * On Cloudflare a cron trigger fires at the start of every minute its
 * expression matches. The local runtime fires none: it runs a scheduled
 * handler only when asked to. So while the harness serves a build it asks,
 * at the start of each minute, for every trigger the build declares that
 * matches that minute, and the handler is told the minute as its scheduled
 * time. Nothing is fired early or more often to save the suite time: a
 * trigger that runs every ten minutes does not run in a five-minute grade,
 * here as there.
 *
 * What is not modelled: the platform takes up to fifteen minutes to start
 * firing a trigger that a deploy has just added or changed. Here a trigger
 * fires from the first minute. A handler that fails is not run again.
 */

/** The cron triggers in a build's configuration, in the order its Workers and triggers are declared. */
export function scheduledTriggers(built: BuiltConfig): ScheduledTrigger[] {
  return built.workers.flatMap((w) =>
    w.triggers
      .filter((t) => t.type === "scheduled" && typeof t.props.schedule === "string")
      .map((t) => ({ worker: w.name, cron: t.props.schedule as string })),
  );
}

/** Asks for one scheduled invocation. Never throws: a failure is an outcome. */
export type CronDispatch = (trigger: ScheduledTrigger, scheduledTime: number) => Promise<{ ok: boolean; outcome: string }>;

/** Dispatch through the local runtime's explorer, which runs the Worker's own scheduled handler. */
export function explorerDispatch(baseUrl: string): CronDispatch {
  const api = `${baseUrl.replace(/\/$/, "")}/cdn-cgi/local/explorer/api/local/scheduled`;
  return async (trigger, scheduledTime) => {
    try {
      const res = await fetch(`${api}?worker=${encodeURIComponent(trigger.worker)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cron: trigger.cron, scheduled_time: scheduledTime }),
        // A scheduled handler may run for as long as the platform lets it. The clock does not wait for it.
        signal: AbortSignal.timeout(120_000),
      });
      const body = (await res.json().catch(() => null)) as {
        success?: boolean;
        result?: { outcome?: string } | null;
        errors?: Array<{ message?: string }>;
      } | null;
      const outcome = body?.result?.outcome ?? body?.errors?.[0]?.message ?? `HTTP ${res.status}`;
      return { ok: res.ok && body?.success === true && outcome === "ok", outcome };
    } catch (err) {
      return { ok: false, outcome: err instanceof Error ? err.message : String(err) };
    }
  };
}

export interface CronClock {
  /** What has been fired so far. */
  fires(): CronFire[];
  /** Stops the clock. Handlers already running are given a moment and then left to the server's own end. */
  stop(): Promise<void>;
}

export interface CronClockOptions {
  triggers: ScheduledTrigger[];
  dispatch: CronDispatch;
  /** Told of everything the clock does, as it does it. */
  onFire?: (fire: CronFire) => void;
  onLog?: (line: string) => void;
  /** Where a caller keeps the count across several servings of the same build. */
  record?: CronRecord;
  now?: () => number;
  /** Resolves at `untilMs`, or when the signal aborts. A test passes its own. */
  wait?: (untilMs: number, signal: AbortSignal) => Promise<void>;
}

const realWait = (untilMs: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, Math.max(0, untilMs - Date.now()));
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

const clockTime = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/**
 * Starts firing `triggers` on the minute. With none, the clock does nothing
 * and costs nothing. A trigger whose expression cannot be read is reported
 * and never fired.
 */
export function startCronClock(options: CronClockOptions): CronClock {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? realWait;
  const log = options.onLog ?? (() => {});
  const record = options.record;
  const fired: CronFire[] = [];
  const running = new Set<Promise<void>>();
  const stopping = new AbortController();

  const understood: Array<{ trigger: ScheduledTrigger; schedule: CronSchedule }> = [];
  const known = (list: ScheduledTrigger[], t: ScheduledTrigger) => list.some((k) => k.worker === t.worker && k.cron === t.cron);
  for (const trigger of options.triggers) {
    const parsed = parseCron(trigger.cron);
    if (record && !known(record.triggers, trigger)) record.triggers.push(trigger);
    if (parsed.ok) {
      understood.push({ trigger, schedule: parsed.schedule });
      const next = nextCronTime(parsed.schedule, now());
      log(
        next === null
          ? `Cron trigger "${trigger.cron}" on ${trigger.worker} never fires.`
          : `Cron trigger "${trigger.cron}" on ${trigger.worker}: next at ${clockTime(next)} UTC, in ${Math.round((next - now()) / 1000)} s.`,
      );
    } else {
      if (record && !known(record.notUnderstood, trigger)) record.notUnderstood.push({ ...trigger, error: parsed.error });
      log(`Cron trigger "${trigger.cron}" on ${trigger.worker} is not understood and will not be fired: ${parsed.error}.`);
    }
  }

  const fire = (trigger: ScheduledTrigger, scheduledTime: number) => {
    const run = options.dispatch(trigger, scheduledTime).then((result) => {
      const entry: CronFire = { ...trigger, scheduledTime, ok: result.ok, outcome: result.outcome };
      fired.push(entry);
      if (record) {
        record.fired += 1;
        if (!result.ok) {
          record.failed += 1;
          if (record.failures.length < 5 && !record.failures.includes(result.outcome)) record.failures.push(result.outcome);
        }
      }
      options.onFire?.(entry);
      log(`Fired cron trigger "${trigger.cron}" on ${trigger.worker} for ${clockTime(scheduledTime)} UTC: ${result.outcome}.`);
    });
    running.add(run);
    void run.finally(() => running.delete(run));
  };

  const loop = (async () => {
    if (understood.length === 0) return;
    while (!stopping.signal.aborted) {
      const minute = minuteStart(now()) + 60_000;
      await wait(minute, stopping.signal);
      if (stopping.signal.aborted) return;
      for (const { trigger, schedule } of understood) if (schedule.matches(minute)) fire(trigger, minute);
    }
  })();

  return {
    fires: () => [...fired],
    async stop() {
      stopping.abort();
      await loop;
      if (running.size === 0) return;
      // The server is about to be stopped, and a handler still running goes with it.
      await Promise.race([Promise.allSettled([...running]), new Promise((r) => setTimeout(r, 500))]);
    },
  };
}
