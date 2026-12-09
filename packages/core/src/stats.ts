import { seededRandom } from "./experiment.ts";

/**
 * Small-sample statistics for agent benchmarks. Trials are expensive, so n is
 * usually 3-10 per cell: every rate is reported with an interval, and variant
 * comparisons are paired by task rather than pooled.
 */

export interface Interval {
  low: number;
  high: number;
}

export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((s, v) => s + v, 0) / values.length;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Sample standard deviation (n - 1). */
export function stddev(values: number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  const variance =
    values.reduce((s, v) => s + (v - m) * (v - m), 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/**
 * Wilson score interval for a binomial proportion. Unlike the normal
 * approximation it stays inside [0, 1] and behaves at n < 10 and at 0% / 100%.
 */
export function wilsonInterval(
  successes: number,
  n: number,
  z = 1.96,
): Interval {
  if (n <= 0) return { low: 0, high: 1 };
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half =
    (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    low: Math.max(0, centre - half),
    high: Math.min(1, centre + half),
  };
}

export interface BootstrapOptions {
  iterations?: number;
  seed?: number;
  confidence?: number;
}

/** Percentile bootstrap interval for the mean. Deterministic for a given seed. */
export function bootstrapMeanInterval(
  values: number[],
  options: BootstrapOptions = {},
): Interval {
  if (values.length === 0) return { low: 0, high: 0 };
  if (values.length === 1) return { low: values[0], high: values[0] };
  const iterations = options.iterations ?? 2000;
  const confidence = options.confidence ?? 0.95;
  const rand = seededRandom(options.seed ?? 7);
  const n = values.length;
  const means: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) sum += values[Math.floor(rand() * n)];
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  const pick = (q: number) =>
    means[Math.min(iterations - 1, Math.max(0, Math.floor(q * iterations)))];
  return { low: pick(alpha), high: pick(1 - alpha) };
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
  let acc = 0;
  for (let i = 1; i <= k; i++) acc += Math.log(n - k + i) - Math.log(i);
  return acc;
}

/**
 * Unbiased pass@k from `passes` successes in `n` trials: the probability that
 * at least one of k trials drawn without replacement passed.
 */
export function passAtK(passes: number, n: number, k: number): number {
  if (n <= 0 || k <= 0) return 0;
  const kk = Math.min(k, n);
  if (n - passes < kk) return 1;
  return 1 - Math.exp(logChoose(n - passes, kk) - logChoose(n, kk));
}

/**
 * Two-sided exact sign test on paired differences (zeros dropped). With the
 * handful of tasks a benchmark has, this is the honest significance check: it
 * assumes nothing about the size or distribution of the differences.
 */
export function signTestPValue(differences: number[]): number {
  const nonZero = differences.filter((d) => d !== 0);
  const n = nonZero.length;
  if (n === 0) return 1;
  const positives = nonZero.filter((d) => d > 0).length;
  const k = Math.min(positives, n - positives);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += Math.exp(logChoose(n, i));
  return Math.min(1, (2 * tail) / Math.pow(2, n));
}
