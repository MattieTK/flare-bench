/**
 * Traffic at a stated rate, in real time.
 *
 * A load test sends the next request when the last one returns, so it runs
 * as fast as the app does. That is the right way to find what a request
 * costs and the wrong way to find what a timer costs: an app that saves its
 * state every minute has a minute's worth to save only if a minute's worth
 * arrived. This sends each stream's requests on a fixed schedule whatever the
 * app is doing (an open loop), which is what the app will see in production.
 */
export interface PacedStream {
  id: string;
  /** Requests per second. */
  perSecond: number;
  /** Sends request `index` of this stream. Resolves false, or rejects, when it was not served correctly. */
  send(index: number): Promise<boolean>;
}

export interface PacedResult {
  /** Wall time from the first scheduled request to the last response. */
  seconds: number;
  sent: Record<string, number>;
  failed: Record<string, number>;
  /** The furthest any request was sent behind its schedule. */
  maxLagMs: number;
}

/** How many requests a stream sends in `seconds`: one at each whole multiple of its period. */
export function pacedCount(perSecond: number, seconds: number): number {
  return perSecond > 0 && seconds > 0 ? Math.max(1, Math.floor(perSecond * seconds)) : 0;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runPaced(seconds: number, streams: PacedStream[]): Promise<PacedResult> {
  const start = performance.now();
  const sent: Record<string, number> = {};
  const failed: Record<string, number> = {};
  const inflight: Array<Promise<void>> = [];
  let maxLagMs = 0;

  await Promise.all(
    streams.map(async (stream) => {
      sent[stream.id] = 0;
      failed[stream.id] = 0;
      const count = pacedCount(stream.perSecond, seconds);
      const gapMs = 1000 / stream.perSecond;
      for (let i = 0; i < count; i++) {
        const wait = start + i * gapMs - performance.now();
        if (wait > 0) await sleep(wait);
        else maxLagMs = Math.max(maxLagMs, -wait);
        sent[stream.id] += 1;
        inflight.push(
          stream.send(i).then(
            (ok) => {
              if (!ok) failed[stream.id] += 1;
            },
            () => {
              failed[stream.id] += 1;
            },
          ),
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
    sent,
    failed,
    maxLagMs: Math.round(maxLagMs),
  };
}
