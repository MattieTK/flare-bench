import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  evaluateConfigAssertions,
  parseBuildOutput,
  PRODUCTION_CONTEXT,
  type BuiltConfig,
  type CheckResult,
  type ConfigContextSpec,
  type TaskConfigSpec,
} from "@flare-bench/core";

/** Reads the project's current Build Output, or null when there is none or it is unreadable. */
export function readBuiltConfig(projectDir: string): BuiltConfig | null {
  const root = join(projectDir, ".cloudflare", "output", "v1");
  const rootFile = join(root, "config.json");
  if (!existsSync(rootFile)) return null;
  try {
    const workersDir = join(root, "workers");
    const workers = existsSync(workersDir)
      ? readdirSync(workersDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && existsSync(join(workersDir, e.name, "worker.config.json")))
          .map((e) => ({
            dir: e.name,
            config: JSON.parse(readFileSync(join(workersDir, e.name, "worker.config.json"), "utf8")),
          }))
      : [];
    return parseBuildOutput({ rootConfig: JSON.parse(readFileSync(rootFile, "utf8")), workers });
  } catch {
    return null;
  }
}

export interface ContextBuild {
  context: ConfigContextSpec;
  config: BuiltConfig | null;
  durationMs: number;
  /** Why there is no config, when there is none. */
  error?: string;
}

/**
 * Builds the project in one context and reads the result. The build replaces
 * the project's Build Output, so the caller builds the context it means to
 * serve last.
 */
export function buildConfigContext(
  projectDir: string,
  context: ConfigContextSpec,
  cfBin: string,
  env: Record<string, string>,
): ContextBuild {
  const started = Date.now();
  const mode = context.mode ?? "production";
  const proc = spawnSync(cfBin, ["build", "--mode", mode], {
    cwd: projectDir,
    encoding: "utf8",
    env: { ...env, ...(context.preview ? { CLOUDFLARE_PREVIEW_BUILD: "true" } : {}) },
    timeout: 120_000,
  });
  const durationMs = Date.now() - started;
  if (proc.status !== 0) {
    return {
      context,
      config: null,
      durationMs,
      error: (proc.stderr || proc.stdout || "cf build failed").slice(-400),
    };
  }
  const config = readBuiltConfig(projectDir);
  if (!config) return { context, config: null, durationMs, error: "cf build left no readable Build Output" };
  // The output records the context it was built for; a mismatch means the
  // build did not do what was asked and nothing should be read into it.
  if (config.mode !== mode || config.isPreview !== (context.preview === true)) {
    return {
      context,
      config: null,
      durationMs,
      error: `Build Output is for mode "${config.mode}"${config.isPreview ? " (preview)" : ""}, expected "${mode}"${context.preview ? " (preview)" : ""}`,
    };
  }
  return { context, config, durationMs };
}

/**
 * Builds a task's extra config contexts. Run this before the production build
 * the grader serves; pass that build's config to `checkTaskConfig` afterwards.
 */
export function buildExtraContexts(
  projectDir: string,
  spec: TaskConfigSpec | undefined,
  cfBin: string,
  env: Record<string, string>,
): ContextBuild[] {
  return (spec?.contexts ?? [])
    .filter((c) => c.id !== PRODUCTION_CONTEXT.id)
    .map((c) => buildConfigContext(projectDir, c, cfBin, env));
}

/** Runs a task's config assertions over the production config and the extra contexts. */
export function checkTaskConfig(
  spec: TaskConfigSpec,
  production: BuiltConfig | null,
  extras: ContextBuild[],
): CheckResult[] {
  const contexts: Record<string, BuiltConfig | undefined> = {
    [PRODUCTION_CONTEXT.id]: production ?? undefined,
  };
  for (const build of extras) contexts[build.context.id] = build.config ?? undefined;
  const checks = evaluateConfigAssertions(contexts, spec.assertions, spec.category);
  // Say why a context is missing, once, on the checks that needed it.
  for (const build of extras) {
    if (build.config || !build.error) continue;
    for (const [i, assertion] of spec.assertions.entries()) {
      const uses =
        assertion.context === build.context.id ||
        ("from" in assertion && assertion.from === build.context.id) ||
        ("as" in assertion && assertion.as === build.context.id);
      if (uses && !checks[i].passed) {
        checks[i] = {
          ...checks[i],
          detail: `Context "${build.context.id}" did not build: ${build.error}`.slice(0, 600),
        };
      }
    }
  }
  return checks;
}
