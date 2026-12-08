import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import type {
  FrameworkMigrationSpec,
  GitDiffSummary,
  TransferAuditCheck,
  TransferAuditReport,
} from "@flare-bench/core";

export interface BuildArtifactMetrics {
  hasBuildOutput: boolean;
  bundleRawBytes: number;
  bundleGzipBytes: number;
  assetBytes: number;
}

export function inspectBuildArtifacts(projectDir: string): BuildArtifactMetrics {
  const outDir = join(projectDir, ".cloudflare", "output", "v1");
  const cfgPath = join(outDir, "config.json");
  if (!existsSync(cfgPath)) {
    return {
      hasBuildOutput: false,
      bundleRawBytes: 0,
      bundleGzipBytes: 0,
      assetBytes: 0,
    };
  }

  let valid = false;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<
      string,
      unknown
    >;
    valid = Boolean(parsed && typeof parsed === "object");
  } catch {
    valid = false;
  }
  if (!valid) {
    return {
      hasBuildOutput: false,
      bundleRawBytes: 0,
      bundleGzipBytes: 0,
      assetBytes: 0,
    };
  }

  let bundleRawBytes = 0;
  let bundleGzipBytes = 0;
  let assetBytes = 0;

  const walk = (dir: string, isAssets: boolean) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, isAssets || entry.name === "assets");
      } else if (entry.isFile()) {
        if (entry.name === "config.json" && dir === outDir) continue;
        const size = statSync(full).size;
        if (
          !isAssets &&
          (entry.name.endsWith(".js") ||
            entry.name.endsWith(".mjs") ||
            entry.name.endsWith(".wasm"))
        ) {
          bundleRawBytes += size;
          bundleGzipBytes += gzipSync(readFileSync(full)).byteLength;
        } else {
          assetBytes += size;
        }
      }
    }
  };
  walk(outDir, false);

  return {
    hasBuildOutput: true,
    bundleRawBytes,
    bundleGzipBytes,
    assetBytes,
  };
}

function findMatchingFiles(projectDir: string, pattern: string): string[] {
  if (!pattern.includes("*")) {
    return existsSync(join(projectDir, pattern)) ? [pattern] : [];
  }
  const relDir = dirname(pattern);
  const searchDir = relDir === "." ? projectDir : join(projectDir, relDir);
  if (!existsSync(searchDir)) {
    return [];
  }
  const prefix = basename(pattern).split("*")[0];
  try {
    return readdirSync(searchDir)
      .filter((name) => name.startsWith(prefix))
      .map((name) => (relDir === "." ? name : join(relDir, name)));
  } catch {
    return [];
  }
}

export function auditTransferCompleteness(
  projectDir: string,
  spec: FrameworkMigrationSpec,
  _gitDiff?: GitDiffSummary,
): TransferAuditReport {
  const checks: TransferAuditCheck[] = [];

  const cfCfgPath = join(projectDir, "cloudflare.config.ts");
  const hasCloudflareConfig = existsSync(cfCfgPath);
  const cfCfgText = hasCloudflareConfig ? readFileSync(cfCfgPath, "utf8") : "";

  const hasConfigExport =
    cfCfgText.includes("defineConfig") ||
    cfCfgText.includes("satisfies CloudflareConfig") ||
    cfCfgText.includes("export default");

  const cfgSyntaxBasic =
    hasCloudflareConfig &&
    hasConfigExport &&
    cfCfgText.includes("compatibilityDate") &&
    cfCfgText.includes("worker");

  checks.push({
    id: "cloudflare-config",
    label: "cloudflare.config.ts generated with CloudflareConfig, worker & compatibilityDate",
    passed: cfgSyntaxBasic,
    severity: "required",
    detail: !hasCloudflareConfig
      ? "Missing cloudflare.config.ts"
      : cfgSyntaxBasic
        ? "Valid cloudflare.config.ts structure"
        : "cloudflare.config.ts missing required config export/worker/compatibilityDate",
  });

  // Check expected config files
  const missingExpected = spec.expectedConfigFiles.filter(
    (pat) => findMatchingFiles(projectDir, pat).length === 0,
  );
  checks.push({
    id: "expected-config-files",
    label: "Expected project & framework config files present",
    passed: missingExpected.length === 0,
    severity: "recommended",
    detail:
      missingExpected.length === 0
        ? spec.expectedConfigFiles.join(", ")
        : `Missing: ${missingExpected.join(", ")}`,
  });

  // Inspect package.json
  const pkgPath = join(projectDir, "package.json");
  let pkg: {
    type?: string;
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } = {};
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as typeof pkg;
    } catch {
      pkg = {};
    }
  }
  const allDeps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
  };

  const hasModuleType = pkg.type === "module";
  checks.push({
    id: "package-type-module",
    label: 'package.json declares "type": "module"',
    passed: hasModuleType,
    severity: "recommended",
    detail: hasModuleType
      ? '"type": "module" present'
      : `type=${pkg.type ?? "unset"}`,
  });

  const hasCfDep = Boolean(allDeps.cf);
  checks.push({
    id: "cf-dependency",
    label: "cf package added to project dependencies",
    passed: hasCfDep,
    severity: "recommended",
    detail: hasCfDep ? `cf@${allDeps.cf}` : "cf not listed in package.json",
  });

  // Inspect framework config files for adapter mentions
  const rootConfigTexts = [
    cfCfgText,
    ...[
      "vite.config.ts",
      "vite.config.mts",
      "vite.config.js",
      "astro.config.mjs",
      "astro.config.ts",
      "nuxt.config.ts",
      "svelte.config.js",
      "next.config.ts",
      "next.config.mjs",
      "rsbuild.config.ts",
      "docusaurus.config.ts",
      "waku.config.ts",
      "hugo.toml",
      "app.json",
      "docs/.vitepress/config.ts",
    ]
      .filter((f) => existsSync(join(projectDir, f)))
      .map((f) => readFileSync(join(projectDir, f), "utf8")),
  ].join("\n");

  const hasExpectedAdapter =
    Boolean(allDeps[spec.expectedAdapter]) ||
    rootConfigTexts.includes(spec.expectedAdapter) ||
    Boolean(allDeps["@cloudflare/vite-plugin"]) ||
    Boolean(allDeps.vinext) ||
    Boolean(allDeps.cf);

  checks.push({
    id: "expected-adapter",
    label: `Cloudflare adapter/plugin (${spec.expectedAdapter}) configured`,
    passed: hasExpectedAdapter,
    severity: "required",
    detail: hasExpectedAdapter
      ? `Found Cloudflare adapter/plugin integration`
      : `Expected ${spec.expectedAdapter} not detected`,
  });

  // Conflicting adapters
  const conflictingPrefixes = [
    "@vercel/",
    "@netlify/",
    "@sveltejs/adapter-auto",
    "@sveltejs/adapter-vercel",
    "@sveltejs/adapter-netlify",
  ];
  const conflictingAdapters = Object.keys(allDeps).filter((dep) =>
    conflictingPrefixes.some((p) => dep.startsWith(p)),
  );
  checks.push({
    id: "no-conflicting-adapters",
    label: "No conflicting Vercel/Netlify/auto deployment adapters",
    passed: conflictingAdapters.length === 0,
    severity: "recommended",
    detail:
      conflictingAdapters.length === 0
        ? "Clean adapter dependencies"
        : `Conflicting: ${conflictingAdapters.join(", ")}`,
  });

  // Unresolved TODO items left by cf migrate
  const todoItems = cfCfgText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /\/\/\s*TODO|FIXME/i.test(line));
  const hasUnresolvedTodos = todoItems.length > 0;
  checks.push({
    id: "no-unresolved-todos",
    label: "No unresolved TODO markers in cloudflare.config.ts",
    passed: !hasUnresolvedTodos,
    severity: "recommended",
    detail: hasUnresolvedTodos
      ? `${todoItems.length} TODO(s): ${todoItems[0]}`
      : "No TODO markers",
  });

  // Scripts check
  const scriptsText = JSON.stringify(pkg.scripts ?? {});
  const hasCfScripts =
    scriptsText.includes("cf ") ||
    scriptsText.includes("vite") ||
    scriptsText.includes("deploy");
  checks.push({
    id: "cf-scripts",
    label: "package.json scripts wired for cf / deploy",
    passed: hasCfScripts,
    severity: "recommended",
    detail: JSON.stringify(pkg.scripts ?? {}),
  });

  // Wrangler-specific multi-primitive transfer check
  if (spec.id === "wrangler-complex") {
    const expectedBindings = [
      "APP_DB",
      "APP_BUCKET",
      "APP_KV",
      "STATE_DO",
      "EVENTS_QUEUE",
      "SAMPLE_WORKFLOW",
    ];
    const missing = expectedBindings.filter((b) => !cfCfgText.includes(b));
    const hasStaging = cfCfgText.includes("staging");
    checks.push({
      id: "wrangler-bindings-preserved",
      label: "All Wrangler bindings (D1, R2, KV, DO, Queue, Workflow, staging) transferred",
      passed: missing.length === 0 && hasStaging,
      severity: "required",
      detail:
        missing.length === 0 && hasStaging
          ? "All 6 bindings + staging mode transferred cleanly"
          : `Missing bindings=[${missing.join(", ")}] staging=${hasStaging}`,
    });
  }

  // .gitignore check
  const gitignorePath = join(projectDir, ".gitignore");
  const gitignoreText = existsSync(gitignorePath)
    ? readFileSync(gitignorePath, "utf8")
    : "";
  checks.push({
    id: "gitignore-hygiene",
    label: ".gitignore excludes Cloudflare build/state artifacts",
    passed:
      gitignoreText.includes(".wrangler") ||
      gitignoreText.includes(".cloudflare"),
    severity: "recommended",
    detail: existsSync(gitignorePath) ? ".gitignore present" : "Missing .gitignore",
  });

  const buildArtifacts = inspectBuildArtifacts(projectDir);
  checks.push({
    id: "build-output-v1",
    label: "Build Output Specification v1 (.cloudflare/output/v1/config.json) valid",
    passed: buildArtifacts.hasBuildOutput,
    severity: "recommended",
    detail: buildArtifacts.hasBuildOutput
      ? `raw=${buildArtifacts.bundleRawBytes}B gzip=${buildArtifacts.bundleGzipBytes}B assets=${buildArtifacts.assetBytes}B`
      : "Build output not generated yet",
  });

  const requiredChecks = checks.filter((c) => c.severity === "required");
  const recommendedChecks = checks.filter((c) => c.severity === "recommended");
  const requiredPassed = requiredChecks.filter((c) => c.passed).length;
  const recommendedPassed = recommendedChecks.filter((c) => c.passed).length;

  return {
    passed: requiredPassed === requiredChecks.length,
    requiredPassed,
    requiredTotal: requiredChecks.length,
    recommendedPassed,
    recommendedTotal: recommendedChecks.length,
    hasCloudflareConfig,
    hasBuildOutput: buildArtifacts.hasBuildOutput,
    hasExpectedAdapter,
    hasModuleType,
    hasUnresolvedTodos,
    todoItems,
    conflictingAdapters,
    checks,
  };
}
