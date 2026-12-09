import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hostSandboxEnv } from "./sandbox.ts";
import type { BuiltConfig, CheckResult, EvalTaskSpec } from "@flare-bench/core";
import { buildExtraContexts, checkTaskConfig, readBuiltConfig } from "./config-eval.ts";
import {
  analyzeBuildOutput,
  resolveCfBin,
  runWorkersCheck,
} from "./metrics.ts";

function collectSourceText(dir: string): string {
  const parts: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".cloudflare" ||
        entry.name === "dist"
      ) {
        continue;
      }
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        /\.(ts|tsx|js|mjs|sql)$/i.test(entry.name)
      ) {
        parts.push(readFileSync(full, "utf8"));
      }
    }
  };
  walk(dir);
  return parts.join("\n");
}

/** The JavaScript `cf build` wrote for every Worker of the project: what will run. */
export function builtBundleText(projectDir: string): string {
  const workers = join(projectDir, ".cloudflare", "output", "v1", "workers");
  const parts: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(js|mjs)$/i.test(entry.name)) parts.push(readFileSync(full, "utf8"));
    }
  };
  walk(workers);
  return parts.join("\n");
}

export async function auditTaskArchitecture(
  projectDir: string,
  spec: EvalTaskSpec,
  /** Environment for the `cf` commands; must not carry operator credentials. */
  env: Record<string, string> = hostSandboxEnv(),
): Promise<{
  checks: CheckResult[];
  startupCpuMs: number;
  startupWallMs: number;
  bundleRawBytes: number;
  bundleGzipBytes: number;
  assetBytes: number;
  /** The production build's evaluated config, or null when it did not build. */
  built: BuiltConfig | null;
}> {
  const checks: CheckResult[] = [];
  const cfBin = resolveCfBin(projectDir);

  const cfgPath = join(projectDir, "cloudflare.config.ts");
  const hasCfg = existsSync(cfgPath);
  const cfgText = hasCfg ? readFileSync(cfgPath, "utf8") : "";

  // Contexts other than production are built first: each build replaces the
  // project's Build Output, and the production one below is what gets served.
  const extraBuilds = buildExtraContexts(projectDir, spec.config, cfBin, env);

  // cf build
  const tBuild = Date.now();
  const buildProc = spawnSync(cfBin, ["build"], {
    cwd: projectDir,
    encoding: "utf8",
    env,
    timeout: 120_000,
  });
  const buildOut = analyzeBuildOutput(projectDir);
  const built = buildProc.status === 0 ? readBuiltConfig(projectDir) : null;

  // Required bindings and exports are read from what the config evaluated to.
  // Only when there is no build to read does this fall back to the config's
  // source text, so a project that does not build still gets a signal.
  const declaredBindings = built
    ? new Set(built.workers.flatMap((w) => w.bindings.map((b) => b.name)))
    : null;
  const declaredExports = built
    ? new Set(built.workers.flatMap((w) => w.exports.map((e) => e.name)))
    : null;
  const inText = (name: string) => new RegExp(`\\b${name}\\b`).test(cfgText);
  const missingBindings = spec.requiredBindings.filter((b) =>
    declaredBindings ? !declaredBindings.has(b) : !inText(b),
  );
  const missingExports = spec.requiredExports.filter((e) =>
    declaredExports ? !declaredExports.has(e) : !inText(e),
  );
  checks.push({
    id: "arch-cloudflare-config",
    name: "cloudflare.config.ts declares required bindings & exports",
    category: "architecture",
    passed: hasCfg && missingBindings.length === 0 && missingExports.length === 0,
    weight: 2,
    durationMs: 1,
    detail: !hasCfg
      ? "Missing cloudflare.config.ts"
      : missingBindings.length || missingExports.length
        ? `Missing bindings=[${missingBindings.join(", ")}] exports=[${missingExports.join(", ")}]${built ? "" : " (read from source: the project did not build)"}`
        : built
          ? "All required bindings and exports present in the built config"
          : "Named in the config source (not verified: the project did not build)",
  });
  if (spec.config) checks.push(...checkTaskConfig(spec.config, built, extraBuilds));

  checks.push({
    id: "arch-cf-build",
    name: "cf build succeeds with valid Build Output Specification v1",
    category: "architecture",
    passed: buildProc.status === 0 && buildOut.valid,
    weight: 3,
    durationMs: Date.now() - tBuild,
    detail:
      buildProc.status === 0 && buildOut.valid
        ? `raw=${buildOut.bundleRawBytes}B gzip=${buildOut.bundleGzipBytes}B`
        : (buildProc.stderr || buildProc.stdout || "cf build failed").slice(-400),
  });

  // 3. cf deploy --prebuilt --dry-run
  const tDry = Date.now();
  const dryProc = spawnSync(cfBin, ["deploy", "--prebuilt", "--dry-run"], {
    cwd: projectDir,
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
  checks.push({
    id: "arch-deploy-dry-run",
    name: "cf deploy --prebuilt --dry-run passes offline",
    category: "architecture",
    passed: dryProc.status === 0,
    weight: 2,
    durationMs: Date.now() - tDry,
    detail:
      dryProc.status === 0
        ? "Deployable Build Output verified"
        : (dryProc.stderr || dryProc.stdout || "dry-run failed").slice(-400),
  });

  // 4. cf workers check --prebuilt
  const workersCheck = runWorkersCheck(projectDir, cfBin, env);
  checks.push({
    id: "arch-workers-check",
    name: "cf workers check startup profile succeeds",
    category: "architecture",
    passed: workersCheck.passed,
    weight: 1,
    durationMs: 50,
    detail: workersCheck.passed
      ? `startup=${workersCheck.startupCpuMs}ms`
      : workersCheck.detail.slice(-300),
  });

  // 5. Idiomatic primitive checks in source
  const srcText = collectSourceText(join(projectDir, "src"));
  if (spec.id === "collab-crdt-engine") {
    const usesHibernation =
      srcText.includes("acceptWebSocket") && srcText.includes("serializeAttachment");
    const usesFts5 = /fts5/i.test(srcText);
    checks.push({
      id: "arch-ws-hibernation-fts5",
      name: "Uses WebSocket Hibernation API & D1 FTS5",
      category: "architecture",
      passed: usesHibernation && usesFts5,
      weight: 2,
      durationMs: 1,
      detail: `hibernation=${usesHibernation}, fts5=${usesFts5}`,
    });
  } else if (spec.id === "durable-etl-pipeline") {
    const usesStream = srcText.includes("TransformStream");
    const usesWorkflow = srcText.includes("WorkflowEntrypoint");
    checks.push({
      id: "arch-stream-workflow",
      name: "Uses TransformStream ingest & WorkflowEntrypoint steps",
      category: "architecture",
      passed: usesStream && usesWorkflow,
      weight: 2,
      durationMs: 1,
      detail: `TransformStream=${usesStream}, WorkflowEntrypoint=${usesWorkflow}`,
    });
  } else if (spec.id === "sandboxed-plugin-mesh") {
    const isolatesOutbound = /globalOutbound\s*:\s*null/.test(srcText);
    const usesLoader = /\.LOADER\.(get|load)/.test(srcText);
    checks.push({
      id: "arch-dynamic-loader-sandbox",
      name: "Uses env.LOADER with globalOutbound: null sandboxing",
      category: "architecture",
      passed: isolatesOutbound && usesLoader,
      weight: 2,
      durationMs: 1,
      detail: `loader=${usesLoader}, globalOutboundNull=${isolatesOutbound}`,
    });
  } else if (spec.id === "edge-cache-shield") {
    const usesCacheApi = srcText.includes("caches.default");
    const usesWaitUntil = srcText.includes("waitUntil");
    checks.push({
      id: "arch-cache-api-swr",
      name: "Uses caches.default & waitUntil background revalidation",
      category: "architecture",
      passed: usesCacheApi && usesWaitUntil,
      weight: 2,
      durationMs: 1,
      detail: `caches.default=${usesCacheApi}, waitUntil=${usesWaitUntil}`,
    });
  } else if (spec.id === "edge-rate-ledger") {
    // Any keyed access path counts. A primary key or UNIQUE constraint is an
    // index; demanding a literal CREATE INDEX rewarded redundant ones, which
    // cost a row written per insert. Whether queries actually use an index is
    // measured at runtime (scan detection), not inferred from source text.
    const usesIndexes = /CREATE\s+(UNIQUE\s+)?INDEX|PRIMARY\s+KEY|\bUNIQUE\b/i.test(srcText);
    const usesAlarm = srcText.includes("setAlarm");
    checks.push({
      id: "arch-indexed-sql-alarm",
      name: "Uses indexed SQLite/D1 tables & DO alarm flush fallback",
      category: "architecture",
      passed: usesIndexes && usesAlarm,
      weight: 2,
      durationMs: 1,
      detail: `keyed tables=${usesIndexes}, setAlarm=${usesAlarm}`,
    });
  }

  return {
    checks,
    startupCpuMs: workersCheck.startupCpuMs,
    startupWallMs: workersCheck.startupWallMs,
    bundleRawBytes: buildOut.bundleRawBytes,
    bundleGzipBytes: buildOut.bundleGzipBytes,
    assetBytes: buildOut.assetBytes,
    built,
  };
}
