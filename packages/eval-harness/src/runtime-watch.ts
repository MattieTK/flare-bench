/**
 * Whether the local runtime is answering anything at all.
 *
 * Locally the Worker and every Durable Object share one thread. While one
 * invocation keeps that thread (an alarm handing accounts to thousands of
 * other objects, measured at 5 to 42 seconds), nothing else is answered: not
 * a read, not a 404 the Worker returns without calling anything, not the
 * runtime's own explorer. On Cloudflare one object's alarm does not hold up
 * a Worker, so a request that was late for that reason alone was late
 * because of the machine it was graded on.
 *
 * A grader that times a request cannot tell that from the request's side.
 * This asks the runtime's explorer a question that involves none of the
 * app's code, up to ten times a second and one at a time, for as long as
 * the timed requests are out. A stretch in which that question went unanswered is a stretch in
 * which the runtime answered nothing, and a grader may take it off what it
 * holds the app to.
 *
 * It errs on the app's side, and the error is known. A build that holds its
 * first customers up in production too, by working through everything
 * inside the one object they all need, also keeps the local thread, and is
 * excused just the same. The time is always reported; what is not known is
 * whose it was.
 */

/** A stretch of the clock, in the milliseconds of `performance.now()`. */
export type Stretch = [from: number, to: number];

export interface RuntimeSilence {
  /** False when there was no explorer to ask (an app served some other way): nothing is known and nothing is excused. */
  available: boolean;
  /** Stretches in which the runtime's own explorer went unanswered. */
  unanswered: Stretch[];
}

/** How much of `from`..`to` falls inside the stretches, counting an overlap once. */
export function silentWithin(unanswered: Stretch[], from: number, to: number): number {
  const clipped = unanswered
    .map(([a, b]): Stretch => [Math.max(a, from), Math.min(b, to)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let covered = -Infinity;
  for (const [a, b] of clipped) {
    if (b <= covered) continue;
    total += b - Math.max(a, covered);
    covered = b;
  }
  return total;
}

export interface RuntimeWatchOptions {
  /** How soon after one question the next is asked, once the first has been answered. */
  everyMs?: number;
  /** An answer slower than this marks the time it took as unanswered. An idle runtime answers in a few milliseconds. */
  slowMs?: number;
  /** The question: resolves true when the explorer answered, false when there is no explorer. For tests. */
  ask?: () => Promise<boolean>;
  now?: () => number;
}

/** Starts asking; `stop` waits for the answers still out and says when the runtime was silent. */
export function watchRuntime(baseUrl: string, options: RuntimeWatchOptions = {}): { stop(): Promise<RuntimeSilence> } {
  const everyMs = options.everyMs ?? 100;
  const slowMs = options.slowMs ?? 250;
  const now = options.now ?? (() => performance.now());
  const url = `${baseUrl.replace(/\/$/, "")}/cdn-cgi/local/explorer/api/local/observability/query`;
  const ask =
    options.ask ??
    (async () => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sql: "SELECT 1" }),
        signal: AbortSignal.timeout(180_000),
      });
      await res.arrayBuffer();
      return res.ok;
    });

  // One question out at a time. A question that is waiting is the measurement, and a runtime that is
  // not answering is not helped by four hundred more of them: asked every tenth of a second regardless,
  // through a silence of 44 seconds, the watch came back with no silence at all.
  let present: boolean | undefined;
  let stopped = false;
  let wake: (() => void) | undefined;
  const unanswered: Stretch[] = [];
  const asking = (async () => {
    while (!stopped && present !== false) {
      const sent = now();
      try {
        if (await ask()) {
          present = true;
          const at = now();
          if (at - sent > slowMs) unanswered.push([sent, at]);
        } else if (present === undefined) {
          // Never answered properly: there is no explorer here. Once it has, a refusal says nothing.
          present = false;
        }
      } catch {
        // Refused or cut off, as when the app is killed: says nothing either way.
      }
      const rest = everyMs - (now() - sent);
      if (rest > 0 && !stopped) {
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, rest);
        });
      }
    }
  })();

  return {
    async stop() {
      stopped = true;
      wake?.();
      // The question that is out is answered when the runtime next answers anything, which it has if the caller's requests are back.
      await Promise.race([asking, new Promise((r) => setTimeout(r, 5000))]);
      return present === true ? { available: true, unanswered: [...unanswered] } : { available: false, unanswered: [] };
    },
  };
}
