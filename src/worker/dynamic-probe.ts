import type { Env } from "./env.ts";

const DEFAULT_PROBE_MODULE = `
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/ssrf-test") {
      try {
        await fetch("https://example.com/");
        return Response.json({ blocked: false });
      } catch (err) {
        return Response.json({ blocked: true, error: String(err) });
      }
    }
    let acc = 0;
    for (let i = 0; i < 500; i++) {
      acc += (i * 31) % 97;
    }
    return Response.json({ ok: true, checksum: acc, path: url.pathname });
  },
};
`;

export interface DynamicProbeResult {
  ok: boolean;
  loadMs: number;
  coldMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  iterations: number;
  sampleResponse: unknown;
  egressBlocked: boolean;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[idx] * 100) / 100;
}

export async function runDynamicWorkerProbe(
  env: Env,
  options?: { code?: string; iterations?: number },
): Promise<DynamicProbeResult> {
  const code = options?.code?.trim() || DEFAULT_PROBE_MODULE;
  const iterations = Math.max(1, Math.min(50, options?.iterations ?? 15));

  const tLoadStart = performance.now();
  const stub = env.LOADER.load({
    compatibilityDate: "2026-12-03",
    mainModule: "plugin.js",
    modules: {
      "plugin.js": code,
    },
    globalOutbound: null,
  });
  const entrypoint = stub.getEntrypoint();
  const loadMs = Math.round((performance.now() - tLoadStart) * 100) / 100;

  const tColdStart = performance.now();
  const coldRes = await entrypoint.fetch("https://probe.internal/compute");
  const sampleResponse = (await coldRes.json().catch(() => null)) as unknown;
  const coldMs = Math.round((performance.now() - tColdStart) * 100) / 100;

  const warmSamples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    const r = await entrypoint.fetch(`https://probe.internal/compute?i=${i}`);
    await r.arrayBuffer();
    warmSamples.push(performance.now() - t0);
  }
  warmSamples.sort((a, b) => a - b);

  const ssrfRes = await entrypoint.fetch("https://probe.internal/ssrf-test");
  const ssrfJson = (await ssrfRes.json().catch(() => ({
    blocked: false,
  }))) as { blocked?: boolean };

  return {
    ok: coldRes.ok,
    loadMs,
    coldMs,
    p50Ms: percentile(warmSamples, 50),
    p95Ms: percentile(warmSamples, 95),
    p99Ms: percentile(warmSamples, 99),
    iterations,
    sampleResponse,
    egressBlocked: Boolean(ssrfJson.blocked),
  };
}
