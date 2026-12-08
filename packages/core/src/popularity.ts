import type {
  AudienceTier,
  FrameworkMigrationSpec,
  FrameworkNpmPopularitySpec,
  FrameworkPopularityMeta,
  FrameworkPopularityMetrics,
  NpmDependencyAttributionDetail,
} from "./types.ts";

export const DEV_DEP_CLI_DISCOUNT = 25;
export const NPM_DOWNLOADS_SNAPSHOT_AT = "2026-12-08T17:03:00Z";

/**
 * Verified 30-day npm downloads snapshot (December 2026) used as deterministic baseline
 * for tests/offline execution and as per-package fallback when live npm calls fail.
 */
export const NPM_DOWNLOADS_SNAPSHOT: Record<string, number> = {
  // Generators
  "create-vite": 7688962,
  "create-next-app": 2016440,
  "@angular/cli": 32307135,
  "create-vue": 252122,
  "create-expo-app": 450326,
  "create-astro": 469447,
  "create-react-router": 28803,
  "create-hono": 9146,
  "@tanstack/cli": 239378,
  sv: 617387,
  "create-nuxt": 172239,
  "create-cloudflare": 59315,
  vitepress: 8395618,
  "create-docusaurus": 36193,
  "create-mastra": 32400,
  "create-payload-app": 51936,
  "create-t3-app": 4512,
  "create-fumadocs-app": 11901,
  "create-rsbuild": 61687,
  "create-qwik": 10171,
  "create-solid": 6639,
  "create-vike": 6457,
  "@shopify/create-hydrogen": 9544,
  "create-analog": 20854,
  "create-waku": 2749,

  // Core runtimes & weighted stack dependencies
  vite: 1216923070,
  next: 391826097,
  "@angular/core": 36090012,
  vue: 112391149,
  expo: 73893457,
  astro: 53398924,
  "react-router": 338454284,
  hono: 480339477,
  "@tanstack/react-start": 64272157,
  "@sveltejs/kit": 21310408,
  nuxt: 15140796,
  wrangler: 209537462,
  "@docusaurus/core": 8620968,
  "@mastra/core": 15313317,
  payload: 6386715,
  "fumadocs-core": 15117955,
  "@rsbuild/core": 11031459,
  "@builder.io/qwik": 293792,
  "@solidjs/start": 1099536,
  vike: 520931,
  "@shopify/hydrogen": 526435,
  "@analogjs/platform": 181408,
  waku: 299501,
  honox: 55286,
  "@t3-oss/env-nextjs": 15286007,
  "@trpc/server": 35520239,
  tailwindcss: 790751236,
};

function logNorm(val: number, logLo: number, logHi: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  const x = Math.log10(val);
  return Math.max(0, Math.min(1, (x - logLo) / (logHi - logLo)));
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

export function scoreToAudienceTier(score: number): AudienceTier {
  if (score >= 80) return "T1";
  if (score >= 65) return "T2";
  if (score >= 50) return "T3";
  if (score >= 30) return "T4";
  return "T5";
}

export function collectRequiredNpmPackages(
  specs: FrameworkMigrationSpec[],
): string[] {
  const pkgs = new Set<string>();
  for (const spec of specs) {
    const pSpec = spec.npmPopularitySpec;
    if (!pSpec) continue;
    if (pSpec.method === "direct-npm") {
      pkgs.add(pSpec.generatorPackage);
      pkgs.add(pSpec.corePackage);
    } else if (pSpec.method === "weighted-dependencies") {
      pkgs.add(pSpec.generatorPackage);
      pkgs.add(pSpec.baselineGeneratorPackage);
      for (const dep of pSpec.dependencyWeights) {
        pkgs.add(dep.pkg);
      }
    }
  }
  return [...pkgs];
}

function fallbackPopularitySpec(
  spec: FrameworkMigrationSpec,
): FrameworkNpmPopularitySpec {
  if (spec.npmPopularitySpec) return spec.npmPopularitySpec;
  if (spec.generatorPackage.startsWith("fixture:")) {
    return {
      method: "fixture",
      note: "Synthetic multi-primitive fixture — excluded from npm download ranking",
    };
  }
  if (spec.generatorPackage.startsWith("binary:")) {
    return {
      method: "non-npm",
      note: "Go binary (non-npm) — excluded from npm download ranking",
    };
  }
  return {
    method: "non-npm",
    note: "No npm package specification configured",
  };
}

export function computeFrameworkPopularity(
  spec: FrameworkMigrationSpec,
  downloadsByPkg: Record<string, number>,
  meta: { fetchedAt: string; source: "live-npm" | "snapshot" },
): FrameworkPopularityMetrics {
  const pSpec = fallbackPopularitySpec(spec);

  const getDl = (pkg: string) =>
    Math.max(0, Number(downloadsByPkg[pkg] ?? 0) || 0);

  if (pSpec.method === "direct-npm") {
    const genDl = getDl(pSpec.generatorPackage);
    const isDev = Boolean(pSpec.generatorIsDevDep);
    const effGenDl = isDev ? Math.round(genDl / DEV_DEP_CLI_DISCOUNT) : genDl;
    const coreDl = getDl(pSpec.corePackage);

    const coreScoreRaw = 60 * logNorm(coreDl, 4.0, 9.0);
    const genScoreRaw = 40 * logNorm(effGenDl, 2.5, 6.9);
    const popularityScore = round1(coreScoreRaw + genScoreRaw);

    return {
      method: "direct-npm",
      npmRank: null,
      popularityScore,
      tier: scoreToAudienceTier(popularityScore),
      generatorPackage: pSpec.generatorPackage,
      generatorIsDevDep: isDev,
      generatorDownloads30d: genDl,
      effectiveGeneratorDownloads30d: effGenDl,
      corePackage: pSpec.corePackage,
      coreDownloads30d: coreDl,
      coreScore: round1(coreScoreRaw),
      generatorScore: round1(genScoreRaw),
      fetchedAt: meta.fetchedAt,
      source: meta.source,
    };
  }

  if (pSpec.method === "weighted-dependencies") {
    const genDl = getDl(pSpec.generatorPackage);
    const isDev = Boolean(pSpec.generatorIsDevDep);
    const effGenDl = isDev ? Math.round(genDl / DEV_DEP_CLI_DISCOUNT) : genDl;
    const baselineGenDl = getDl(pSpec.baselineGeneratorPackage);
    const denom = baselineGenDl + effGenDl;
    const shareRatio = denom > 0 ? effGenDl / denom : 0;

    const dependencyBreakdown: NpmDependencyAttributionDetail[] =
      pSpec.dependencyWeights.map((d) => {
        const raw = getDl(d.pkg);
        const attributed = Math.round(raw * d.weight * shareRatio);
        return {
          pkg: d.pkg,
          weight: d.weight,
          rawDownloads30d: raw,
          attributedDownloads30d: attributed,
        };
      });

    const effectiveCoreDl = dependencyBreakdown.reduce(
      (sum, row) => sum + row.attributedDownloads30d,
      0,
    );
    const coreScoreRaw = 60 * logNorm(effectiveCoreDl, 4.0, 9.0);
    const genScoreRaw = 40 * logNorm(effGenDl, 2.5, 6.9);
    const popularityScore = round1(coreScoreRaw + genScoreRaw);

    return {
      method: "weighted-dependencies",
      npmRank: null,
      popularityScore,
      tier: scoreToAudienceTier(popularityScore),
      generatorPackage: pSpec.generatorPackage,
      generatorIsDevDep: isDev,
      generatorDownloads30d: genDl,
      effectiveGeneratorDownloads30d: effGenDl,
      corePackage: `weighted(${pSpec.dependencyWeights.map((d) => d.pkg).join(", ")})`,
      coreDownloads30d: effectiveCoreDl,
      coreScore: round1(coreScoreRaw),
      generatorScore: round1(genScoreRaw),
      baselineGeneratorPackage: pSpec.baselineGeneratorPackage,
      baselineGeneratorDownloads30d: baselineGenDl,
      generatorShareRatio: shareRatio,
      dependencyBreakdown,
      note: `Weighted dependency attribution scaled by generator share (${(shareRatio * 100).toFixed(2)}% vs ${pSpec.baselineGeneratorPackage})`,
      fetchedAt: meta.fetchedAt,
      source: meta.source,
    };
  }

  return {
    method: pSpec.method,
    npmRank: null,
    popularityScore: null,
    tier: null,
    generatorPackage: null,
    generatorIsDevDep: false,
    generatorDownloads30d: null,
    effectiveGeneratorDownloads30d: null,
    corePackage: null,
    coreDownloads30d: null,
    coreScore: null,
    generatorScore: null,
    note: pSpec.note,
    fetchedAt: meta.fetchedAt,
    source: meta.source,
  };
}

export function rankFrameworksByNpmPopularity(
  specs: FrameworkMigrationSpec[],
  downloadsByPkg: Record<string, number>,
  meta: { fetchedAt: string; source: "live-npm" | "snapshot" },
): {
  frameworks: FrameworkMigrationSpec[];
  popularityMeta: FrameworkPopularityMeta;
} {
  const enriched = specs.map((spec) => {
    const popularity = computeFrameworkPopularity(spec, downloadsByPkg, meta);
    return {
      ...spec,
      popularity,
      audienceTier: popularity.tier ?? undefined,
      audienceScore: popularity.popularityScore ?? undefined,
    };
  });

  const npmRanked = enriched
    .filter((s) => s.popularity.popularityScore !== null)
    .sort((a, b) => {
      const scoreDiff =
        (b.popularity.popularityScore ?? 0) -
        (a.popularity.popularityScore ?? 0);
      if (scoreDiff !== 0) return scoreDiff;
      const coreDiff =
        (b.popularity.coreDownloads30d ?? 0) -
        (a.popularity.coreDownloads30d ?? 0);
      if (coreDiff !== 0) return coreDiff;
      return (
        (b.popularity.effectiveGeneratorDownloads30d ?? 0) -
        (a.popularity.effectiveGeneratorDownloads30d ?? 0)
      );
    })
    .map((s, idx) => ({
      ...s,
      popularity: {
        ...s.popularity,
        npmRank: idx + 1,
      },
    }));

  const unranked = enriched
    .filter((s) => s.popularity.popularityScore === null)
    .sort((a, b) => {
      const order = (m?: string) => (m === "non-npm" ? 0 : 1);
      return order(a.popularity.method) - order(b.popularity.method);
    });

  const frameworks = [...npmRanked, ...unranked];

  return {
    frameworks,
    popularityMeta: {
      fetchedAt: meta.fetchedAt,
      source: meta.source,
      rankedCount: npmRanked.length,
      totalCount: frameworks.length,
    },
  };
}
