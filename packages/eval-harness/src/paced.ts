/**
 * Traffic at a stated rate, in real time.
 *
 * A load test sends the next request when the last one returns, so it runs
 * as fast as the app does. That is the right way to find what a request
 * costs and the wrong way to find what a timer costs: an app that saves its
 * state every minute has a minute's worth to save only if a minute's worth
 * arrived. This sends each stream's requests on a fixed schedule whatever the
 * app is doing (an open loop), which is what the app will see in production.
 *
 * With one bound: how many requests are in flight at once. The local runtime
 * is one thread, and it stops. It commits every object's storage with an
 * fsync on that thread, and its own trace store was measured holding it for
 * up to 2.6 seconds, about once a minute, at a thousand requests a second.
 * An open loop with nothing to bound it turns a stall of one second into a
 * thousand requests in flight, each on a new connection, and the proxy in
 * front of the runtime refuses most of them (the listen backlog is 128 on
 * macOS). Those are failures of the harness and they were being counted
 * against the app. So when the bound is reached a request waits for a place
 * and is sent late: the lag is recorded, nothing is dropped, and the stream
 * catches up when the app does.
 */
export interface PacedStream {
  id: string;
  /** Requests per second. */
  perSecond: number;
  /** Sends request `index` of this stream. Resolves false, or rejects, when it was not served correctly. */
  send(index: number): Promise<boolean>;
}

export interface PacedOptions {
  /** The most requests in flight at once, over all streams. */
  maxInFlight?: number;
  /**
   * Do not send requests whose turn has not come by the time the stretch is
   * over. Without it every request is sent, however late, and a stretch the
   * app cannot keep up with runs long. With it the stretch ends on time and
   * `sent` is less than `scheduled`.
   */
  stopAtEnd?: boolean;
}

/** In flight at once unless a caller says otherwise: well under the backlog of anything in front of the app. */
export const DEFAULT_MAX_IN_FLIGHT = 64;

export interface PacedResult {
  /** Wall time from the first scheduled request to the last response. */
  seconds: number;
  /** What each stream was to send in the stretch. */
  scheduled: Record<string, number>;
  sent: Record<string, number>;
  failed: Record<string, number>;
  /** The furthest any request was sent behind its schedule. */
  maxLagMs: number;
  /** The most requests in flight at once. */
  maxInFlight: number;
}

/** How many requests a stream sends in `seconds`: one at each whole multiple of its period. */
export function pacedCount(perSecond: number, seconds: number): number {
  return perSecond > 0 && seconds > 0 ? Math.max(1, Math.floor(perSecond * seconds)) : 0;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runPaced(seconds: number, streams: PacedStream[], options: PacedOptions = {}): Promise<PacedResult> {
  const start = performance.now();
  const limit = Math.max(1, Math.floor(options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT));
  const scheduled: Record<string, number> = {};
  const sent: Record<string, number> = {};
  const failed: Record<string, number> = {};
  const inflight: Array<Promise<void>> = [];
  let maxLagMs = 0;
  let active = 0;
  let maxInFlight = 0;
  // Requests waiting for a place, in the order their turns came.
  const waiting: Array<() => void> = [];
  const release = () => {
    const next = waiting.shift();
    // The place goes straight to whoever is waiting, so `active` does not change.
    if (next) next();
    else active -= 1;
  };
  const over = () => options.stopAtEnd === true && performance.now() - start >= seconds * 1000;

  await Promise.all(
    streams.map(async (stream) => {
      sent[stream.id] = 0;
      failed[stream.id] = 0;
      const count = pacedCount(stream.perSecond, seconds);
      scheduled[stream.id] = count;
      const gapMs = 1000 / stream.perSecond;
      for (let i = 0; i < count; i++) {
        const due = start + i * gapMs;
        const wait = due - performance.now();
        if (wait > 0) await sleep(wait);
        if (active < limit) active += 1;
        else await new Promise<void>((resolve) => waiting.push(resolve));
        if (over()) {
          release();
          break;
        }
        maxLagMs = Math.max(maxLagMs, performance.now() - due);
        maxInFlight = Math.max(maxInFlight, active);
        sent[stream.id] += 1;
        inflight.push(
          stream
            .send(i)
            .then(
              (ok) => {
                if (!ok) failed[stream.id] += 1;
              },
              () => {
                failed[stream.id] += 1;
              },
            )
            .then(release),
        );
      }
    }),
  );
  // The stretch lasts as long as it was asked to, however few requests the
  // slowest stream had left to send.
  const remaining = seconds * 1000 - (performance.now() - start);
  if (remaining > 0) await sleep(remaining);
  await Promise.all(inflight);
  return {
    seconds: (performance.now() - start) / 1000,
    scheduled,
    sent,
    failed,
    maxLagMs: Math.round(maxLagMs),
    maxInFlight,
  };
}
