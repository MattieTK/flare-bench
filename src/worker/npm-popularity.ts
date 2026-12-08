import {
  FRAMEWORK_SPECS,
  NPM_DOWNLOADS_SNAPSHOT,
  NPM_DOWNLOADS_SNAPSHOT_AT,
  collectRequiredNpmPackages,
  rankFrameworksByNpmPopularity,
  type FrameworkMigrationSpec,
  type FrameworkPopularityMeta,
} from "@flare-bench/core";
import type { Env } from "./env.ts";

const NPM_POPULARITY_CACHE_KEY = "npm:popularity:v1";
const NPM_POPULARITY_TTL_SECONDS = 6 * 60 * 60;
const NPM_POINT_URL = "https://api.npmjs.org/downloads/point/last-month/";

interface CachedPopularityPayload {
  frameworks: FrameworkMigrationSpec[];
  popularityMeta: FrameworkPopularityMeta;
}

export async function fetchLiveNpmDownloads(
  packages: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ downloads: Record<string, number>; liveSuccessCount: number }> {
  const downloads: Record<string, number> = { ...NPM_DOWNLOADS_SNAPSHOT };
  let liveSuccessCount = 0;

  const unscoped = packages.filter((p) => !p.startsWith("@"));
  const scoped = packages.filter((p) => p.startsWith("@"));

  if (unscoped.length > 0) {
    try {
      const res = await fetchImpl(
        `${NPM_POINT_URL}${unscoped.map(encodeURIComponent).join(",")}`,
        {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(8000),
        },
      );
      if (res.ok) {
        const body = (await res.json()) as Record<
          string,
          { downloads?: number } | null
        >;
        if (unscoped.length === 1) {
          const single = body as unknown as {
            package?: string;
            downloads?: number;
          };
          if (
            typeof single?.downloads === "number" &&
            Number.isFinite(single.downloads) &&
            single.downloads > 0
          ) {
            downloads[unscoped[0]] = single.downloads;
            liveSuccessCount++;
          }
        } else if (body && typeof body === "object") {
          for (const pkg of unscoped) {
            const val = body[pkg]?.downloads;
            if (typeof val === "number" && Number.isFinite(val) && val > 0) {
              downloads[pkg] = val;
              liveSuccessCount++;
            }
          }
        }
      }
    } catch {
      // keep snapshot fallback for unscoped packages
    }
  }

  for (let i = 0; i < scoped.length; i += 3) {
    if (i > 0) {
      await new Promise((r) => setTimeout(r, 120));
    }
    const batch = scoped.slice(i, i + 3);
    const settled = await Promise.allSettled(
      batch.map(async (pkg) => {
        const res = await fetchImpl(
          `${NPM_POINT_URL}${encodeURIComponent(pkg)}`,
          {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(6000),
          },
        );
        if (!res.ok) return null;
        const json = (await res.json()) as { downloads?: number };
        const val = json?.downloads;
        if (typeof val === "number" && Number.isFinite(val) && val > 0) {
          return { pkg, val };
        }
        return null;
      }),
    );
    for (const item of settled) {
      if (item.status === "fulfilled" && item.value) {
        downloads[item.value.pkg] = item.value.val;
        liveSuccessCount++;
      }
    }
  }

  return { downloads, liveSuccessCount };
}

export async function getRankedFrameworksWithPopularity(
  env: Env,
  opts?: { forceRefresh?: boolean; fetchImpl?: typeof fetch },
): Promise<CachedPopularityPayload> {
  if (env.BENCH_ENV === "test") {
    return rankFrameworksByNpmPopularity(
      FRAMEWORK_SPECS,
      NPM_DOWNLOADS_SNAPSHOT,
      {
        fetchedAt: NPM_DOWNLOADS_SNAPSHOT_AT,
        source: "snapshot",
      },
    );
  }

  if (!opts?.forceRefresh) {
    const cached = await env.BENCH_CACHE.get<CachedPopularityPayload>(
      NPM_POPULARITY_CACHE_KEY,
      "json",
    );
    if (
      cached &&
      Array.isArray(cached.frameworks) &&
      cached.frameworks.length === FRAMEWORK_SPECS.length &&
      cached.popularityMeta
    ) {
      return cached;
    }
  }

  const requiredPkgs = collectRequiredNpmPackages(FRAMEWORK_SPECS);
  const { downloads, liveSuccessCount } = await fetchLiveNpmDownloads(
    requiredPkgs,
    opts?.fetchImpl,
  );

  const ranked = rankFrameworksByNpmPopularity(FRAMEWORK_SPECS, downloads, {
    fetchedAt:
      liveSuccessCount > 0
        ? new Date().toISOString()
        : NPM_DOWNLOADS_SNAPSHOT_AT,
    source: liveSuccessCount > 0 ? "live-npm" : "snapshot",
  });

  await env.BENCH_CACHE.put(
    NPM_POPULARITY_CACHE_KEY,
    JSON.stringify(ranked),
    { expirationTtl: NPM_POPULARITY_TTL_SECONDS },
  );

  return ranked;
}
