import { FRAMEWORK_SPECS } from "@flare-bench/core";
import {
  listCfReleases,
  recordCfReleaseIfNew,
  updateCfRelease,
} from "./db.ts";
import type { Env } from "./env.ts";

export const CF_NPM_DIST_TAGS_URL =
  "https://registry.npmjs.org/-/package/cf/dist-tags";

export interface CheckCfReleaseOptions {
  source?: string;
  distTag?: string;
  explicitVersion?: string;
  force?: boolean;
  dryRun?: boolean;
  seedOnly?: boolean;
  frameworkIds?: string[];
  retryFailedCount?: number;
  fetchImpl?: typeof fetch;
}

export interface CheckCfReleaseResult {
  ok: boolean;
  distTag: string;
  currentVersion: string;
  previousVersion: string | null;
  isNewRelease: boolean;
  triggered: boolean;
  dryRun?: boolean;
  seedOnly?: boolean;
  reason?: string;
  runId?: string;
  workflowInstanceId?: string;
  retryFailedCount?: number;
}

/**
 * Fetches npm dist-tags for the `cf` CLI package (`latest`, etc.).
 */
export async function fetchNpmCfDistTags(
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, string>> {
  const res = await fetchImpl(CF_NPM_DIST_TAGS_URL, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(
      `npm dist-tags lookup failed (${res.status}): ${await res.text()}`,
    );
  }
  const data = (await res.json()) as unknown;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Invalid npm dist-tags payload for cf");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) {
      out[k] = v.trim();
    }
  }
  return out;
}

/**
 * Checks for a new `cf` CLI release (or accepts an explicit webhook version),
 * deduplicates against D1 `cf_releases` and KV `cf:release:<distTag>`, and
 * launches `MigrationMatrixWorkflow` with retryFailedCount >= 1.
 */
export async function checkForCfRelease(
  env: Env,
  opts?: CheckCfReleaseOptions,
): Promise<CheckCfReleaseResult> {
  const distTag = opts?.distTag?.trim() || "latest";
  const kvKey = `cf:release:${distTag}`;

  let currentVersion = opts?.explicitVersion?.trim() || "";
  if (!currentVersion) {
    const tags = await fetchNpmCfDistTags(opts?.fetchImpl);
    currentVersion = tags[distTag] ?? tags.latest ?? "";
  }
  if (!currentVersion) {
    throw new Error(`Could not resolve cf version for dist-tag "${distTag}"`);
  }

  let previousVersion = await env.BENCH_CACHE.get(kvKey);
  if (!previousVersion) {
    const recent = await listCfReleases(env.BENCH_DB, 1);
    previousVersion = recent[0]?.version ?? null;
  }

  const { inserted } = await recordCfReleaseIfNew(env.BENCH_DB, {
    version: currentVersion,
    distTag,
    source: opts?.source ?? "release-watch",
    detectedAt: new Date().toISOString(),
    migrationRunId: null,
    status: opts?.seedOnly ? "seeded" : "detected",
  });

  await env.BENCH_CACHE.put(kvKey, currentVersion);

  if (!inserted && !opts?.force) {
    return {
      ok: true,
      distTag,
      currentVersion,
      previousVersion,
      isNewRelease: false,
      triggered: false,
      reason: "already_recorded",
    };
  }

  if (opts?.seedOnly || opts?.dryRun) {
    if (opts.seedOnly) {
      await updateCfRelease(env.BENCH_DB, currentVersion, {
        status: "seeded",
        source: opts.source ?? "seed",
      });
    }
    return {
      ok: true,
      distTag,
      currentVersion,
      previousVersion,
      isNewRelease: inserted,
      triggered: false,
      dryRun: Boolean(opts?.dryRun),
      seedOnly: Boolean(opts?.seedOnly),
    };
  }

  // Cloudflare Workflow instance IDs only permit [a-zA-Z0-9_-] (no dots) and max 64 chars.
  const safeVer = currentVersion
    .replace(/[^a-zA-Z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const runId = `mig-rel-${safeVer}-${Date.now().toString(36)}`;
  const frameworkIds =
    opts?.frameworkIds && opts.frameworkIds.length > 0
      ? opts.frameworkIds
      : FRAMEWORK_SPECS.map((f) => f.id);
  const retryFailedCount = Math.max(1, opts?.retryFailedCount ?? 1);

  const instance = await env.MIGRATION_WORKFLOW.create({
    id: runId,
    params: {
      runId,
      frameworkIds,
      triggeredBy: `cf-release:${currentVersion}`,
      refreshCfLatest: true,
      targetCfVersion: currentVersion,
      releaseVersion: currentVersion,
      retryFailedCount,
    },
  });

  await updateCfRelease(env.BENCH_DB, currentVersion, {
    migrationRunId: runId,
    status: "triggered",
    source: opts?.source ?? "release-watch",
  });

  return {
    ok: true,
    distTag,
    currentVersion,
    previousVersion,
    isNewRelease: inserted,
    triggered: true,
    runId,
    workflowInstanceId: instance.id,
    retryFailedCount,
  };
}
