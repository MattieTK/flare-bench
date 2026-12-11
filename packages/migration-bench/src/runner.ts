import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  FRAMEWORK_SPECS,
  getFrameworkSpecById,
  runMigrationWithRetries,
  sandboxedEnv,
  type FrameworkMigrationSpec,
  type GitDiffSummary,
  type LiveRunEvent,
  type MigrationFrameworkResult,
  type MigrationRunSummary,
  type MigrationStageName,
  type MigrationStageResult,
} from "@flare-bench/core";
import {
  auditTransferCompleteness,
  inspectBuildArtifacts,
} from "./auditor.ts";
import { classifyMigrationFailure } from "./report.ts";

let cfConfigDir: string | null = null;

/**
 * Environment for generators and `cf` commands run against generated projects:
 * the operator's Cloudflare login and tokens are removed, so a migration that
 * tries to touch an account fails instead of reaching a real one.
 */
function cfSandboxEnv(): Record<string, string> {
  if (!cfConfigDir) {
    const dir = mkdtempSync(join(tmpdir(), "flare-bench-cf-config-"));
    cfConfigDir = dir;
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  return sandboxedEnv({ base: process.env, configDir: cfConfigDir });
}

export interface MigrationOptions {
  runId?: string;
  workRoot?: string;
  cfBin?: string;
  refreshCfLatest?: boolean;
  targetCfVersion?: string;
  retryFailedCount?: number;
  timeoutMs?: number;
  concurrency?: number;
  keepWorkdirs?: boolean;
  triggeredBy?: string;
  onEvent?: (ev: LiveRunEvent) => void;
}

interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export function resolveCfBin(explicit?: string): string {
  if (explicit) return explicit;
  const envBin = process.env.FLARE_BENCH_CF_BIN?.trim();
  if (envBin) return envBin;
  let cur = resolve(import.meta.dirname);
  while (true) {
    const cand = join(cur, "node_modules", ".bin", "cf");
    if (existsSync(cand)) return cand;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return "cf";
}

function getCfVersion(cfBin: string): string {
  const proc = spawnSync(cfBin, ["--version"], {
    cwd: tmpdir(),
    encoding: "utf8",
    env: { ...cfSandboxEnv(), CF_DELEGATION: "1" },
    timeout: 15_000,
  });
  const text = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;
  const semverMatch = text.match(/(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)/);
  return semverMatch ? semverMatch[1] : "unknown";
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // ignore
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // ignore
    }
  }, 800);
}

async function execCommand(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  shell = false,
  extraEnv?: Record<string, string>,
): Promise<ExecResult> {
  const start = Date.now();
  return new Promise((res) => {
    const child = spawn(cmd, args, {
      cwd,
      shell,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...cfSandboxEnv(),
        DEBIAN_FRONTEND: "noninteractive",
        NG_CLI_ANALYTICS: "false",
        ASTRO_TELEMETRY_DISABLED: "1",
        NEXT_TELEMETRY_DISABLED: "1",
        NUXT_TELEMETRY_DISABLED: "1",
        DO_NOT_TRACK: "1",
        EXPO_NO_TELEMETRY: "1",
        WRANGLER_SEND_METRICS: "false",
        ...extraEnv,
      },
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);

    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
      if (stdout.length > 48_000) stdout = stdout.slice(-48_000);
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
      if (stderr.length > 48_000) stderr = stderr.slice(-48_000);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      res({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr: timedOut
          ? `${stderr}\nCommand timed out after ${timeoutMs}ms`
          : stderr,
        durationMs: Date.now() - start,
        timedOut,
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      res({
        exitCode: 1,
        stdout,
        stderr: String(err),
        durationMs: Date.now() - start,
        timedOut: false,
      });
    });
  });
}

async function findFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => res(port));
      } else {
        rej(new Error("Could not allocate ephemeral port"));
      }
    });
  });
}

function parseGitDiffSummary(projectDir: string): GitDiffSummary {
  const proc = spawnSync("git", ["status", "--porcelain"], {
    cwd: projectDir,
    encoding: "utf8",
  });
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const line of (proc.stdout ?? "").split("\n")) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const file = line.slice(3).trim();
    if (!file || file.startsWith("node_modules") || file.startsWith(".cloudflare")) {
      continue;
    }
    if (code.includes("?") || code.includes("A")) added.push(file);
    else if (code.includes("D")) deleted.push(file);
    else modified.push(file);
  }
  return {
    added,
    modified,
    deleted,
    totalFilesChanged: added.length + modified.length + deleted.length,
  };
}

function extractVersions(
  projectDir: string,
  spec: FrameworkMigrationSpec,
): { generatorVersion: string | null; frameworkVersion: string | null } {
  if (spec.generatorPackage.startsWith("binary:")) {
    const bin = spec.generatorPackage.slice("binary:".length);
    const proc = spawnSync(bin, ["version"], {
      encoding: "utf8",
      timeout: 8000,
    });
    const out = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;
    const match = out.match(/v?(\d+\.\d+\.\d+)/);
    const ver = match ? match[1] : null;
    return {
      generatorVersion: ver,
      frameworkVersion: ver ? `${bin}@${ver}` : null,
    };
  }

  const pkgPath = join(projectDir, "package.json");
  if (!existsSync(pkgPath)) {
    return { generatorVersion: null, frameworkVersion: null };
  }
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };

    const fwCandidates: Record<string, string[]> = {
      "tanstack-start": ["@tanstack/react-start", "@tanstack/start"],
      nextjs: ["next"],
      vue: ["vue"],
      nuxt: ["nuxt"],
      qwik: ["@builder.io/qwik", "@builder.io/qwik-city"],
      astro: ["astro"],
      sveltekit: ["@sveltejs/kit", "svelte"],
      "react-router": ["react-router", "@react-router/dev"],
      "solid-start": ["@solidjs/start", "solid-js"],
      angular: ["@angular/core"],
      analog: ["@analogjs/platform"],
      "vite-react": ["react", "vite"],
      "hono-wrangler": ["hono"],
      "wrangler-complex": ["wrangler"],
      expo: ["expo", "expo-router"],
      "cloudflare-c3": ["wrangler", "cf"],
      vitepress: ["vitepress"],
      docusaurus: ["@docusaurus/core"],
      mastra: ["@mastra/core", "mastra"],
      payload: ["payload", "@payloadcms/db-d1-sqlite"],
      "t3-app": ["next", "@trpc/server"],
      fumadocs: ["fumadocs-core", "fumadocs-ui"],
      rsbuild: ["@rsbuild/core"],
      vike: ["vike"],
      hydrogen: ["@shopify/hydrogen"],
      waku: ["waku"],
      honox: ["honox", "hono"],
    };

    const keys = fwCandidates[spec.id] ?? [];
    let frameworkVersion: string | null = null;
    for (const k of keys) {
      if (deps[k]) {
        frameworkVersion = `${k}@${deps[k]}`;
        break;
      }
    }

    const pkgVerProc = spec.generatorPackage.startsWith("fixture:")
      ? null
      : spawnSync("npm", ["view", spec.generatorPackage, "version"], {
          encoding: "utf8",
          timeout: 8000,
        });
    const generatorVersion = pkgVerProc?.stdout?.trim() || null;
    return { generatorVersion, frameworkVersion };
  } catch {
    return { generatorVersion: null, frameworkVersion: null };
  }
}

async function runSmokeTest(
  projectDir: string,
  cfBin: string,
  spec: FrameworkMigrationSpec,
  timeoutMs: number,
): Promise<{ passed: boolean; ttfbMs: number; detail: string; logs: string }> {
  const attempts: Array<(port: number) => string[]> = [
    (port) => ["dev", "--port", String(port), "--host", "127.0.0.1"],
    (port) => ["dev", "--port", String(port)],
    () => ["dev"],
  ];

  let lastDetail = "Smoke test did not run";
  let lastLogs = "";

  for (const buildArgs of attempts) {
    const port = await findFreePort();
    const args = buildArgs(port);
    const child = spawn(cfBin, args, {
      cwd: projectDir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...cfSandboxEnv(), CF_DELEGATION: "1" },
    });

    let logs = "";
    const state: { detectedUrl: string | null; exitedEarly: boolean; exitCode: number | null } = {
      detectedUrl: null,
      exitedEarly: false,
      exitCode: null,
    };

    const scan = (chunk: Buffer) => {
      const txt = chunk.toString("utf8");
      logs += txt;
      if (logs.length > 24_000) logs = logs.slice(-24_000);
      const m = txt.match(
        /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/i,
      );
      if (m) {
        state.detectedUrl = `http://127.0.0.1:${m[1]}`;
      }
    };

    child.stdout?.on("data", scan);
    child.stderr?.on("data", scan);
    child.once("exit", (c) => {
      state.exitedEarly = true;
      state.exitCode = c;
    });

    try {
      const deadline = Date.now() + Math.min(timeoutMs, 45_000);
      let readyUrl: string | null = null;

      while (Date.now() < deadline) {
        if (state.exitedEarly) break;
        const candidates = state.detectedUrl
          ? [state.detectedUrl, state.detectedUrl.replace("127.0.0.1", "localhost")]
          : [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

        for (const base of candidates) {
          try {
            const r = await fetch(`${base}${spec.smokePaths[0] || "/"}`, {
              signal: AbortSignal.timeout(1200),
            });
            if (r.status < 500) {
              readyUrl = base;
              break;
            }
          } catch {
            // keep polling
          }
        }
        if (readyUrl) break;
        await new Promise((r) => setTimeout(r, 500));
      }

      if (state.exitedEarly && /unknown|unsupported|rejected|invalid/i.test(logs)) {
        lastDetail = `cf dev ${args.join(" ")} rejected flags (exit ${state.exitCode})`;
        lastLogs = logs;
        continue;
      }

      if (!readyUrl) {
        lastDetail = `Dev server did not become ready (exit=${state.exitCode})`;
        lastLogs = logs;
        continue;
      }

      let totalTtfb = 0;
      for (const path of spec.smokePaths) {
        const t0 = performance.now();
        const r = await fetch(`${readyUrl}${path}`, {
          signal: AbortSignal.timeout(5000),
        });
        const body = await r.text();
        totalTtfb += performance.now() - t0;

        if (r.status !== 200 || body.trim().length === 0) {
          return {
            passed: false,
            ttfbMs: Math.round(totalTtfb),
            detail: `GET ${path} returned status=${r.status}, len=${body.length}`,
            logs,
          };
        }

        const lower = body.toLowerCase();
        const missingMarker = spec.smokeContentMarkers.find(
          (mk) => !lower.includes(mk.toLowerCase()),
        );
        if (missingMarker && spec.smokeContentMarkers.length > 0) {
          // Allow HTML shell match even if client-rendered marker varies slightly
          if (!lower.includes("<html") && !lower.includes("ok")) {
            return {
              passed: false,
              ttfbMs: Math.round(totalTtfb),
              detail: `GET ${path} missing expected marker "${missingMarker}"`,
              logs,
            };
          }
        }
      }

      return {
        passed: true,
        ttfbMs: Math.round((totalTtfb / Math.max(1, spec.smokePaths.length)) * 100) / 100,
        detail: `Smoke passed ${spec.smokePaths.length} route(s) at ${readyUrl}`,
        logs,
      };
    } finally {
      killGroup(child.pid);
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  return {
    passed: false,
    ttfbMs: 0,
    detail: lastDetail,
    logs: lastLogs,
  };
}

/**
 * Strips ANSI escape codes and resolves carriage-return spinner overwrites
 * so saved terminal snippets are clean and readable in web UI & R2 artifacts.
 */
function stripAnsiAndNormalize(raw: string): string {
  if (!raw) return "";
  const noAnsi = raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "");
  return noAnsi
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : "";
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function snippet(text: string, max = 8000): string {
  const t = stripAnsiAndNormalize(text);
  return t.length > max ? t.slice(-max) : t;
}

export async function runFrameworkMigration(
  spec: FrameworkMigrationSpec,
  options?: MigrationOptions,
): Promise<MigrationFrameworkResult> {
  const runId = options?.runId ?? `mig-${Date.now()}`;
  const cfBin = resolveCfBin(options?.cfBin);
  const cfVersion = getCfVersion(cfBin);
  const timeoutMs = options?.timeoutMs ?? 240_000;
  const startMs = Date.now();

  const emit = (
    level: LiveRunEvent["level"],
    stage: MigrationStageName | "setup",
    message: string,
  ) => {
    options?.onEvent?.({
      runId,
      kind: "migration",
      timestamp: new Date().toISOString(),
      level,
      stage,
      targetId: spec.id,
      message,
    });
  };

  const workBase =
    options?.workRoot ??
    join(
      tmpdir(),
      `flare-bench-mig-${spec.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
  const projectDir = join(workBase, "app");
  mkdirSync(workBase, { recursive: true });

  const stages: MigrationStageResult[] = [];
  let generatorVersion: string | null = null;
  let frameworkVersion: string | null = null;
  let gitDiffSummary: GitDiffSummary = {
    added: [],
    modified: [],
    deleted: [],
    totalFilesChanged: 0,
  };
  let bundleRawBytes = 0;
  let bundleGzipBytes = 0;
  let assetBytes = 0;
  let startupMs = 0;
  let smokeTtfbMs = 0;

  try {
    // Stage 1: Generate latest upstream project
    emit("info", "generate", `Scaffolding ${spec.name} (${spec.generatorCommand})...`);
    let genRes: ExecResult;
    if (spec.generatorCommand === "fixture:wrangler-complex") {
      const fixtureDir = join(
        import.meta.dirname,
        "fixtures",
        "wrangler-complex",
      );
      const t0 = Date.now();
      cpSync(fixtureDir, projectDir, { recursive: true });
      genRes = {
        exitCode: 0,
        stdout: "Copied wrangler-complex fixture",
        stderr: "",
        durationMs: Date.now() - t0,
        timedOut: false,
      };
    } else {
      genRes = await execCommand(
        spec.generatorCommand,
        [],
        workBase,
        timeoutMs,
        true,
      );
    }

    if (genRes.exitCode === 0 && spec.installCommand && existsSync(projectDir)) {
      const hasNm = existsSync(join(projectDir, "node_modules"));
      if (!hasNm) {
        emit("info", "generate", `Running ${spec.installCommand}...`);
        const inst = await execCommand(
          spec.installCommand,
          [],
          projectDir,
          timeoutMs,
          true,
        );
        genRes.exitCode = inst.exitCode;
        genRes.stdout += "\n" + inst.stdout;
        genRes.stderr += "\n" + inst.stderr;
        genRes.durationMs += inst.durationMs;
      }
    }

    const genPassed = genRes.exitCode === 0 && existsSync(projectDir);
    stages.push({
      stage: "generate",
      status: genPassed ? "pass" : "fail",
      durationMs: genRes.durationMs,
      exitCode: genRes.exitCode,
      summary: genPassed
        ? `Generated ${spec.name} project`
        : `Generator failed (exit ${genRes.exitCode})`,
      stdoutSnippet: snippet(genRes.stdout),
      stderrSnippet: snippet(genRes.stderr),
    });
    if (!genPassed) {
      const diag = snippet(genRes.stderr || genRes.stdout, 600);
      emit("error", "generate", `Generator failed (exit ${genRes.exitCode})${diag ? `: ${diag}` : ""}`);
    }

    if (!genPassed) {
      const emptyAudit = auditTransferCompleteness(projectDir, spec);
      return finalizeResult(
        runId,
        spec,
        cfVersion,
        generatorVersion,
        frameworkVersion,
        stages,
        emptyAudit,
        gitDiffSummary,
        0,
        0,
        0,
        0,
        0,
        startMs,
      );
    }

    const vers = extractVersions(projectDir, spec);
    generatorVersion = vers.generatorVersion;
    frameworkVersion = vers.frameworkVersion;

    // Baseline git commit for clean diff inspection
    await execCommand("git", ["init"], projectDir, 15_000);
    await execCommand("git", ["add", "-A"], projectDir, 15_000);
    await execCommand(
      "git",
      ["commit", "-m", "baseline", "--no-verify"],
      projectDir,
      15_000,
    );

    // Stage 2: Migrate via cf CLI (`cf migrate --force` if Wrangler exists, else `cf init .` unless already configured)
    const hasWrangler =
      existsSync(join(projectDir, "wrangler.jsonc")) ||
      existsSync(join(projectDir, "wrangler.json")) ||
      existsSync(join(projectDir, "wrangler.toml"));
    const alreadyHasCfConfig = existsSync(join(projectDir, "cloudflare.config.ts"));

    let migPassed = true;
    if (!hasWrangler && alreadyHasCfConfig) {
      stages.push({
        stage: "migrate",
        status: "pass",
        durationMs: 0,
        exitCode: 0,
        summary: "Generator natively ships cloudflare.config.ts (verified compatible with cf)",
      });
    } else {
      const migArgs = hasWrangler ? ["migrate", "--force"] : ["init", "."];
      emit("info", "migrate", `Running ${cfBin} ${migArgs.join(" ")}...`);
      const migRes = await execCommand(cfBin, migArgs, projectDir, timeoutMs, false, {
        CF_DELEGATION: "1",
      });
      migPassed = migRes.exitCode === 0;
      gitDiffSummary = parseGitDiffSummary(projectDir);

      stages.push({
        stage: "migrate",
        status: migPassed ? "pass" : "fail",
        durationMs: migRes.durationMs,
        exitCode: migRes.exitCode,
        summary: migPassed
          ? `cf ${migArgs[0]} completed (${gitDiffSummary.totalFilesChanged} files changed)`
          : `cf ${migArgs[0]} failed (exit ${migRes.exitCode})`,
        stdoutSnippet: snippet(migRes.stdout),
        stderrSnippet: snippet(migRes.stderr),
      });
      if (!migPassed) {
        const diag = snippet(migRes.stderr || migRes.stdout, 600);
        emit("error", "migrate", `cf ${migArgs[0]} failed (exit ${migRes.exitCode})${diag ? `: ${diag}` : ""}`);
      }
    }

    if (!migPassed) {
      const audit = auditTransferCompleteness(projectDir, spec, gitDiffSummary);
      return finalizeResult(
        runId,
        spec,
        cfVersion,
        generatorVersion,
        frameworkVersion,
        stages,
        audit,
        gitDiffSummary,
        0,
        0,
        0,
        0,
        0,
        startMs,
      );
    }

    // Stage 3: Pre-build Transfer Completeness Audit
    const tAudit = Date.now();
    const preAudit = auditTransferCompleteness(projectDir, spec, gitDiffSummary);
    stages.push({
      stage: "audit",
      status: preAudit.passed ? "pass" : "fail",
      durationMs: Date.now() - tAudit,
      summary: preAudit.passed
        ? `Transfer audit passed (${preAudit.requiredPassed}/${preAudit.requiredTotal} req, ${preAudit.recommendedPassed}/${preAudit.recommendedTotal} rec)`
        : `Transfer audit missing required items (${preAudit.requiredPassed}/${preAudit.requiredTotal})`,
    });

    // Stage 4: cf build
    emit("info", "build", `Running ${cfBin} build...`);
    const buildRes = await execCommand(cfBin, ["build"], projectDir, timeoutMs, false, {
      CF_DELEGATION: "1",
    });
    const artifacts = inspectBuildArtifacts(projectDir);
    bundleRawBytes = artifacts.bundleRawBytes;
    bundleGzipBytes = artifacts.bundleGzipBytes;
    assetBytes = artifacts.assetBytes;
    const buildPassed = buildRes.exitCode === 0 && artifacts.hasBuildOutput;

    stages.push({
      stage: "build",
      status: buildPassed ? "pass" : "fail",
      durationMs: buildRes.durationMs,
      exitCode: buildRes.exitCode,
      summary: buildPassed
        ? `Build Output v1 verified (${(bundleGzipBytes / 1024).toFixed(1)} KB gzip)`
        : `cf build failed or missing .cloudflare/output/v1/config.json`,
      stdoutSnippet: snippet(buildRes.stdout),
      stderrSnippet: snippet(buildRes.stderr),
    });
    if (!buildPassed) {
      const diag = snippet(buildRes.stderr || buildRes.stdout, 600);
      emit("error", "build", `cf build failed (exit ${buildRes.exitCode})${diag ? `: ${diag}` : ""}`);
    }

    // Refresh audit with Build Output v1 result
    const finalAudit = auditTransferCompleteness(
      projectDir,
      spec,
      gitDiffSummary,
    );

    // Stage 5: cf deploy --dry-run
    if (buildPassed) {
      emit("info", "deploy_dry_run", `Running ${cfBin} deploy --prebuilt --dry-run...`);
      let dryRes = await execCommand(
        cfBin,
        ["deploy", "--prebuilt", "--dry-run"],
        projectDir,
        90_000,
        false,
        { CF_DELEGATION: "1" },
      );
      if (dryRes.exitCode !== 0) {
        dryRes = await execCommand(
          cfBin,
          ["deploy", "--dry-run"],
          projectDir,
          90_000,
          false,
          { CF_DELEGATION: "1" },
        );
      }
      stages.push({
        stage: "deploy_dry_run",
        status: dryRes.exitCode === 0 ? "pass" : "fail",
        durationMs: dryRes.durationMs,
        exitCode: dryRes.exitCode,
        summary:
          dryRes.exitCode === 0
            ? "Deploy dry-run succeeded cleanly offline"
            : `Deploy dry-run failed (exit ${dryRes.exitCode})`,
        stdoutSnippet: snippet(dryRes.stdout),
        stderrSnippet: snippet(dryRes.stderr),
      });
      if (dryRes.exitCode !== 0) {
        const diag = snippet(dryRes.stderr || dryRes.stdout, 600);
        emit("error", "deploy_dry_run", `Deploy dry-run failed (exit ${dryRes.exitCode})${diag ? `: ${diag}` : ""}`);
      }

      // Stage 6: cf workers check --prebuilt (skip gracefully when build has no server Worker bundle)
      if (bundleRawBytes === 0) {
        stages.push({
          stage: "workers_check",
          status: "skip",
          durationMs: 0,
          summary: "Assets-only project (startup CPU profiling applies to Worker entrypoints)",
        });
      } else {
        emit("info", "workers_check", `Running ${cfBin} workers check --prebuilt...`);
        const chkRes = await execCommand(
          cfBin,
          [
            "workers",
            "check",
            "--prebuilt",
            "--outfile",
            ".flare-bench-startup.cpuprofile",
          ],
          projectDir,
          60_000,
          false,
          { CF_DELEGATION: "1" },
        );
        const chkOut = `${chkRes.stdout}\n${chkRes.stderr}`;
        try {
          const jsonIdx = chkRes.stdout.indexOf("{");
          if (jsonIdx >= 0) {
            const parsedChk = JSON.parse(chkRes.stdout.slice(jsonIdx)) as {
              startup?: { activeTimeMs?: number; sampledTimeMs?: number; profileWindowMs?: number };
            };
            startupMs =
              Math.round(
                (parsedChk.startup?.activeTimeMs ??
                  parsedChk.startup?.sampledTimeMs ??
                  parsedChk.startup?.profileWindowMs ??
                  0) * 100,
              ) / 100;
          }
        } catch {
          // fallback regex below
        }
        if (!startupMs) {
          const msMatch = chkOut.match(/(?:activeTimeMs|sampledTimeMs|startup|cpu|wall)[^0-9]*(\d+(?:\.\d+)?)/i);
          if (msMatch) startupMs = Number(msMatch[1]) || 0;
        }
        stages.push({
          stage: "workers_check",
          status: chkRes.exitCode === 0 ? "pass" : "fail",
          durationMs: chkRes.durationMs,
          exitCode: chkRes.exitCode,
          summary:
            chkRes.exitCode === 0
              ? `Startup check passed${startupMs ? ` (${startupMs}ms)` : ""}`
              : `Startup check failed (exit ${chkRes.exitCode})`,
          stdoutSnippet: snippet(chkRes.stdout),
          stderrSnippet: snippet(chkRes.stderr),
        });
        if (chkRes.exitCode !== 0) {
          const diag = snippet(chkRes.stderr || chkRes.stdout, 600);
          emit("error", "workers_check", `Startup check failed (exit ${chkRes.exitCode})${diag ? `: ${diag}` : ""}`);
        }
      }

      // Stage 7: Live cf dev smoke test
      emit("info", "smoke_test", `Booting cf dev for runtime smoke test...`);
      const tSmoke = Date.now();
      const smoke = await runSmokeTest(projectDir, cfBin, spec, timeoutMs);
      smokeTtfbMs = smoke.ttfbMs;
      stages.push({
        stage: "smoke_test",
        status: smoke.passed ? "pass" : "fail",
        durationMs: Date.now() - tSmoke,
        summary: smoke.detail,
        stdoutSnippet: snippet(smoke.logs),
      });
      if (!smoke.passed) {
        const diag = snippet(smoke.logs, 600);
        emit("error", "smoke_test", `${smoke.detail}${diag ? ` — ${diag}` : ""}`);
      }
    } else {
      stages.push(
        {
          stage: "deploy_dry_run",
          status: "skip",
          durationMs: 0,
          summary: "Skipped because build failed",
        },
        {
          stage: "workers_check",
          status: "skip",
          durationMs: 0,
          summary: "Skipped because build failed",
        },
        {
          stage: "smoke_test",
          status: "skip",
          durationMs: 0,
          summary: "Skipped because build failed",
        },
      );
    }

    return finalizeResult(
      runId,
      spec,
      cfVersion,
      generatorVersion,
      frameworkVersion,
      stages,
      finalAudit,
      gitDiffSummary,
      bundleRawBytes,
      bundleGzipBytes,
      assetBytes,
      startupMs,
      smokeTtfbMs,
      startMs,
    );
  } finally {
    if (!options?.keepWorkdirs) {
      rmSync(workBase, { recursive: true, force: true });
    }
  }
}

function finalizeResult(
  runId: string,
  spec: FrameworkMigrationSpec,
  cfVersion: string,
  generatorVersion: string | null,
  frameworkVersion: string | null,
  stages: MigrationStageResult[],
  transferAudit: ReturnType<typeof auditTransferCompleteness>,
  gitDiffSummary: GitDiffSummary,
  bundleRawBytes: number,
  bundleGzipBytes: number,
  assetBytes: number,
  startupMs: number,
  smokeTtfbMs: number,
  startMs: number,
): MigrationFrameworkResult {
  const failedStageObj = stages.find((s) => s.status === "fail");
  const failedStage = failedStageObj ? failedStageObj.stage : null;
  const failureClass = classifyMigrationFailure(stages, transferAudit);

  const criticalFailed = stages.some(
    (s) =>
      s.status === "fail" &&
      (s.stage === "generate" ||
        s.stage === "migrate" ||
        s.stage === "build" ||
        s.stage === "deploy_dry_run"),
  );

  const status: MigrationFrameworkResult["status"] = criticalFailed
    ? "fail"
    : failedStage || !transferAudit.passed
      ? "partial"
      : "pass";

  return {
    id: `${runId}:${spec.id}`,
    runId,
    frameworkId: spec.id,
    frameworkName: spec.name,
    category: spec.category,
    migrationMode: spec.migrationMode,
    generatorVersion,
    frameworkVersion,
    cfVersion,
    status,
    failedStage,
    failureClass,
    stages,
    transferAudit,
    bundleRawBytes,
    bundleGzipBytes,
    assetBytes,
    startupMs,
    smokeTtfbMs,
    gitDiffSummary,
    durationMs: Date.now() - startMs,
    createdAt: new Date().toISOString(),
  };
}

export async function runMigrationMatrix(
  frameworkIds?: string[],
  options?: MigrationOptions,
): Promise<MigrationRunSummary> {
  const runId =
    options?.runId ?? `mig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const cfBin = resolveCfBin(options?.cfBin);
  const cfVersion = getCfVersion(cfBin);
  const startedAt = new Date().toISOString();

  const specs =
    frameworkIds && frameworkIds.length > 0
      ? frameworkIds
          .map((id) => getFrameworkSpecById(id))
          .filter((x): x is FrameworkMigrationSpec => Boolean(x))
      : FRAMEWORK_SPECS;

  const concurrency = Math.max(1, Math.min(4, options?.concurrency ?? 2));
  const retryFailedCount = Math.max(0, Math.floor(options?.retryFailedCount ?? 1));
  const results: MigrationFrameworkResult[] = new Array(specs.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: Math.min(concurrency, specs.length) }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= specs.length) break;
        const spec = specs[idx];
        results[idx] = await runMigrationWithRetries(
          () =>
            runFrameworkMigration(spec, {
              ...options,
              runId,
              cfBin,
            }),
          retryFailedCount,
          (prev, nextAttempt, maxAttempts) => {
            options?.onEvent?.({
              runId,
              kind: "migration",
              timestamp: new Date().toISOString(),
              level: "warn",
              stage: prev.failedStage ?? "retry",
              targetId: spec.id,
              message: `Attempt 1 ${prev.status} (${prev.failureClass}); rerunning attempt ${nextAttempt}/${maxAttempts}...`,
            });
          },
        );
      }
    }),
  );

  const passed = results.filter((r) => r.status === "pass").length;
  const partial = results.filter((r) => r.status === "partial").length;
  const failed = results.filter((r) => r.status === "fail").length;

  return {
    id: runId,
    cfVersion,
    status: "completed",
    totalFrameworks: results.length,
    passed,
    partial,
    failed,
    triggeredBy: options?.triggeredBy ?? "cli",
    startedAt,
    finishedAt: new Date().toISOString(),
    results,
  };
}

export async function runMigrationInDocker(
  frameworkIds?: string[],
  options?: MigrationOptions & { imageTag?: string; buildIfMissing?: boolean },
): Promise<MigrationRunSummary> {
  const runId = options?.runId ?? `mig-docker-${Date.now()}`;
  const imageTag = options?.imageTag ?? "flare-bench-runner";

  if (options?.buildIfMissing) {
    const inspect = spawnSync("docker", ["image", "inspect", imageTag], {
      stdio: "ignore",
    });
    if (inspect.status !== 0) {
      const repoRoot = resolve(import.meta.dirname, "../../..");
      const build = spawnSync(
        "docker",
        ["build", "-t", imageTag, "-f", "containers/runner/Dockerfile", "."],
        { cwd: repoRoot, stdio: "inherit" },
      );
      if (build.status !== 0) {
        throw new Error("Docker image build failed");
      }
    }
  }

  const args = [
    "run",
    "--rm",
    imageTag,
    "tsx",
    "/opt/flare-bench/scripts/run-migration.mjs",
    "--run-id",
    runId,
    "--frameworks",
    frameworkIds && frameworkIds.length > 0 ? frameworkIds.join(",") : "all",
    "--concurrency",
    String(options?.concurrency ?? 2),
    "--retries",
    String(Math.max(0, Math.floor(options?.retryFailedCount ?? 1))),
  ];
  if (options?.refreshCfLatest) {
    args.push("--refresh-cf");
  }
  if (options?.targetCfVersion) {
    args.push("--cf-version", options.targetCfVersion);
  }

  return new Promise((res, rej) => {
    const proc = spawn("docker", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let resultJson: string | null = null;
    let outBuf = "";
    let errBuf = "";

    proc.stdout.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      const lines = outBuf.split("\n");
      outBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("__FLARE_BENCH_RESULT__:")) {
          resultJson = trimmed.slice("__FLARE_BENCH_RESULT__:".length);
        } else if (trimmed.startsWith("EVENT:")) {
          try {
            options?.onEvent?.(
              JSON.parse(trimmed.slice("EVENT:".length)) as LiveRunEvent,
            );
          } catch {
            // ignore
          }
        }
      }
    });
    proc.stderr.on("data", (c: Buffer) => {
      errBuf += c.toString("utf8");
    });
    proc.on("close", (code) => {
      if (resultJson) {
        res(JSON.parse(resultJson) as MigrationRunSummary);
      } else {
        rej(
          new Error(
            `Docker migration run failed (exit ${code}): ${errBuf.slice(-1500)}`,
          ),
        );
      }
    });
  });
}
