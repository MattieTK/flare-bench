#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  analyzeCliUsage,
  auditArm,
  compareAxis,
  EVAL_TASKS,
  expandMatrix,
  FRAMEWORK_SPECS,
  HARNESS_SPECS,
  REFERENCE_BASELINES,
  renderEfficiencyResult,
  renderExperimentReport,
  resolveModel,
  SKILLS_VARIANTS,
  type AgentProvider,
  type CellResult,
  type ComparisonAxis,
  type EvalTaskResult,
  type ExperimentMatrix,
  type HarnessId,
  type LiveRunEvent,
} from "@flare-bench/core";
import {
  armExpectationFor,
  evaluateAllTasks,
  evaluateTasksInDocker,
  getHarnessAdapter,
  listHarnessAdapters,
  measureReferenceBaseline,
  probeHarnessVersion,
  readCliLog,
  recorderEnv,
  renderBaselinesModule,
  resolveSkillsVariant,
  runHarnessSession,
  SKILL_BUNDLES,
} from "@flare-bench/eval-harness";
import {
  buildMigrationReport,
  runMigrationInDocker,
  runMigrationMatrix,
} from "@flare-bench/migration-bench";

function printHelp(): void {
  console.log(`
flare-bench CLI — Dual-Direction Cloudflare Benchmarking

Commands:
  eval list
  eval run [--task <id|all>] [--provider <reference|anthropic|openai|google|openrouter|cli>] [--model <name>] [--cli-command <cmd>] [--retries <n>] [--docker] [--upload <workerUrl>] [--out <file>]
  eval verify-reference [--task <id|all>] [--retries <n>] [--docker] [--upload <workerUrl>] [--out <file>]
  eval rebaseline [--task <id|all>] [--runs <n>] [--dry-run]     Re-measure reference solutions' projected bills
  eval efficiency --file <eval-summary.json> [--task <id>]      Print the projected bill and findings of a run

  matrix axes
  matrix plan [--id <name>] [--tasks <ids|all>] [--harnesses <ids>] [--models <ids|aliases>] [--skills <ids>] [--trials <n>] [--seed <n>] [--max-minutes <n>] [--out <file>]
  matrix report --in <results.json> [--compare <axis>:<baseline>:<treatment>]... [--out <file>]

  cli analyze --log <cli.jsonl> [--session-start <iso>]

  harness list
  harness run --harness <id> --model <id|alias> --workspace <dir> --prompt-file <file> [--skills <variant>] [--session-dir <dir>] [--max-minutes <n>] [--max-turns <n>] [--max-usd <n>] [--isolation <auto|home|flags>] [--out <file>]
  harness parse --harness <id> --transcript <file> [--skills <variant>] [--model <id>]
  skills resolve [--variant <id>] [--cache-dir <dir>]

  migrate list
  migrate run [--frameworks <comma-ids|all>] [--docker] [--refresh-cf] [--retries <n>] [--concurrency <n>] [--upload <workerUrl>] [--out <file>] [--markdown <file>]

  remote trigger-eval --url <workerUrl> [--task <id|all>] [--provider <p>] [--model <m>] [--retries <n>]
  remote trigger-migrate --url <workerUrl> [--frameworks <comma-ids|all>] [--retries <n>]
  remote check-release --url <workerUrl> [--force]
  remote status --url <workerUrl>
`);
}

function csv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function logEvent(ev: LiveRunEvent): void {
  const tag = `[${ev.stage}/${ev.targetId}]`;
  console.error(`${ev.timestamp.slice(11, 19)} ${tag} ${ev.message}`);
}

async function uploadResult(url: string, endpoint: string, body: unknown): Promise<void> {
  const target = `${url.replace(/\/$/, "")}${endpoint}`;
  const res = await fetch(target, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Upload to ${target} failed (${res.status}): ${await res.text()}`);
  }
  console.error(`Uploaded results to ${target}`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const group = argv[0];
  const sub = argv[1];

  if (!group || group === "--help" || group === "-h") {
    printHelp();
    return;
  }

  const rest = argv.slice(2);

  if (group === "eval" && sub === "list") {
    for (const t of EVAL_TASKS) {
      console.log(
        `${t.id.padEnd(24)} [${t.difficulty}] ${t.primitives.join(", ")}`,
      );
    }
    return;
  }

  if (group === "eval" && (sub === "run" || sub === "verify-reference")) {
    const { values } = parseArgs({
      args: rest,
      options: {
        task: { type: "string", default: "all" },
        provider: {
          type: "string",
          default: sub === "verify-reference" ? "reference" : "reference",
        },
        model: { type: "string", default: "cloudflare-reference-v1" },
        "cli-command": { type: "string" },
        retries: { type: "string", default: "1" },
        docker: { type: "boolean", default: false },
        upload: { type: "string" },
        out: { type: "string" },
      },
    });

    const taskIds =
      values.task && values.task !== "all"
        ? values.task
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : EVAL_TASKS.map((t) => t.id);

    const agent = {
      provider: (sub === "verify-reference"
        ? "reference"
        : values.provider) as AgentProvider,
      model: values.model,
      cliCommand: values["cli-command"],
    };
    const retryFailedCount = Math.max(0, Number.parseInt(values.retries ?? "1", 10) || 0);

    const summary = values.docker
      ? await evaluateTasksInDocker(taskIds, { agent, retryFailedCount, onEvent: logEvent })
      : await evaluateAllTasks({ taskIds, agent, retryFailedCount, onEvent: logEvent });

    if (values.out) {
      writeFileSync(values.out, JSON.stringify(summary, null, 2));
    }
    if (values.upload) {
      await uploadResult(values.upload, "/api/eval/runs/ingest", summary);
    }

    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (group === "eval" && sub === "rebaseline") {
    const { values } = parseArgs({
      args: rest,
      options: {
        task: { type: "string", default: "all" },
        runs: { type: "string", default: "3" },
        "dry-run": { type: "boolean", default: false },
      },
    });
    const scaled = EVAL_TASKS.filter((t) => t.scale).map((t) => t.id);
    const taskIds =
      values.task && values.task !== "all"
        ? values.task.split(",").map((s) => s.trim()).filter(Boolean)
        : scaled;
    const runs = Math.max(1, Number.parseInt(values.runs ?? "3", 10) || 3);
    const next = { ...REFERENCE_BASELINES };
    for (const taskId of taskIds) {
      const before = REFERENCE_BASELINES[taskId];
      const baseline = await measureReferenceBaseline(taskId, { runs, onEvent: logEvent });
      next[taskId] = baseline;
      const change = before
        ? ` (was $${before.monthlyUsd.toFixed(2)}, ${(((baseline.monthlyUsd - before.monthlyUsd) / before.monthlyUsd) * 100).toFixed(1)}%)`
        : "";
      console.log(
        `${taskId.padEnd(24)} $${baseline.monthlyUsd.toFixed(2)}/mo${change}  spread ${(baseline.spread * 100).toFixed(1)}% over ${baseline.runs} run(s)  ${baseline.phases
          .map((p) => `${p.phaseId}=$${p.usdPerMillionOps}/M`)
          .join(" ")}`,
      );
    }
    if (values["dry-run"]) {
      console.log("Dry run: baselines not written.");
      return;
    }
    const file = join(import.meta.dirname, "../../core/src/reference-baselines.ts");
    writeFileSync(file, renderBaselinesModule(next));
    console.log(`Wrote ${file}`);
    return;
  }

  if (group === "eval" && sub === "efficiency") {
    const { values } = parseArgs({
      args: rest,
      options: { file: { type: "string" }, task: { type: "string" } },
    });
    if (!values.file) throw new Error("--file <eval summary json> is required");
    const summary = JSON.parse(readFileSync(resolve(values.file), "utf8")) as {
      results?: EvalTaskResult[];
    };
    for (const result of summary.results ?? []) {
      if (values.task && result.taskId !== values.task) continue;
      console.log(renderEfficiencyResult(result.taskId, result.efficiency));
      console.log("");
    }
    return;
  }

  if (group === "matrix" && sub === "axes") {
    console.log("Harnesses:");
    for (const h of HARNESS_SPECS) {
      console.log(`  ${h.id.padEnd(12)} [${h.status}] ${h.description}`);
    }
    console.log("\nSkills variants:");
    for (const v of SKILLS_VARIANTS) {
      console.log(`  ${v.id.padEnd(12)} ${v.description}`);
    }
    return;
  }

  if (group === "matrix" && sub === "plan") {
    const { values } = parseArgs({
      args: rest,
      options: {
        id: { type: "string" },
        tasks: { type: "string", default: "all" },
        harnesses: { type: "string", default: "claude-code" },
        models: { type: "string", default: "opus,sonnet" },
        skills: { type: "string", default: "none,cloudflare" },
        trials: { type: "string", default: "3" },
        seed: { type: "string", default: "1" },
        "max-minutes": { type: "string", default: "30" },
        out: { type: "string" },
      },
    });
    const matrix: ExperimentMatrix = {
      id: values.id ?? `matrix-${new Date().toISOString().slice(0, 10)}`,
      tasks:
        values.tasks === "all" ? EVAL_TASKS.map((t) => t.id) : csv(values.tasks),
      harnesses: csv(values.harnesses) as HarnessId[],
      models: csv(values.models),
      skills: csv(values.skills),
      trials: Number.parseInt(values.trials, 10) || 1,
      seed: Number.parseInt(values.seed, 10) || 1,
      budget: {
        maxWallMs: (Number.parseFloat(values["max-minutes"]) || 30) * 60_000,
      },
    };
    const unknownTasks = matrix.tasks.filter(
      (id) => !EVAL_TASKS.some((t) => t.id === id),
    );
    if (unknownTasks.length > 0) {
      throw new Error(`Unknown task ids: ${unknownTasks.join(", ")}`);
    }
    const plan = expandMatrix(matrix);
    if (values.out) {
      writeFileSync(values.out, JSON.stringify({ matrix, ...plan }, null, 2));
    }
    for (const s of plan.skipped) {
      console.error(`skipped ${s.harness}/${s.model}/${s.skills}: ${s.reason}`);
    }
    for (const c of plan.cells) console.log(c.id);
    console.error(
      `${plan.cells.length} cells (${matrix.tasks.length} tasks x ${matrix.trials} trials), up to ${Math.round((plan.cells.length * matrix.budget!.maxWallMs) / 3_600_000 * 10) / 10} agent-hours`,
    );
    return;
  }

  if (group === "matrix" && sub === "report") {
    const { values } = parseArgs({
      args: rest,
      options: {
        in: { type: "string" },
        compare: { type: "string", multiple: true },
        out: { type: "string" },
      },
    });
    if (!values.in) throw new Error("--in <results.json> is required");
    const parsed = JSON.parse(readFileSync(values.in, "utf8")) as
      | CellResult[]
      | { results: CellResult[] };
    const results = Array.isArray(parsed) ? parsed : parsed.results;
    const comparisons = (values.compare ?? []).map((spec) => {
      const [axis, baseline, treatment] = spec.split(":");
      if (!["skills", "model", "harness"].includes(axis) || !baseline || !treatment) {
        throw new Error(
          `--compare expects <skills|model|harness>:<baseline>:<treatment>, got "${spec}"`,
        );
      }
      return compareAxis(results, axis as ComparisonAxis, baseline, treatment);
    });
    const markdown = renderExperimentReport(results, comparisons);
    if (values.out) writeFileSync(values.out, markdown);
    console.log(markdown);
    return;
  }

  if (group === "cli" && sub === "analyze") {
    const { values } = parseArgs({
      args: rest,
      options: {
        log: { type: "string" },
        "session-start": { type: "string" },
      },
    });
    if (!values.log) throw new Error("--log <cli.jsonl> is required");
    console.log(
      JSON.stringify(
        analyzeCliUsage(readCliLog(values.log), values["session-start"]),
        null,
        2,
      ),
    );
    return;
  }

  if (group === "harness" && sub === "list") {
    for (const adapter of listHarnessAdapters()) {
      const version = probeHarnessVersion(adapter.bin);
      console.log(
        `${adapter.id.padEnd(12)} ${adapter.bin.padEnd(8)} ${(version ?? "not installed").padEnd(14)} isolation=${adapter.isolationModes.join("|")} auth=${adapter.authEnv.filter((k) => !k.endsWith("_BASE_URL")).join("|")}`,
      );
    }
    return;
  }

  if (group === "harness" && sub === "run") {
    const { values } = parseArgs({
      args: rest,
      options: {
        harness: { type: "string" },
        model: { type: "string" },
        skills: { type: "string", default: "none" },
        workspace: { type: "string" },
        "prompt-file": { type: "string" },
        "session-dir": { type: "string" },
        "max-minutes": { type: "string", default: "30" },
        "max-turns": { type: "string" },
        "max-usd": { type: "string" },
        isolation: { type: "string", default: "auto" },
        "cache-dir": { type: "string" },
        out: { type: "string" },
      },
    });
    if (!values.harness || !values.model || !values.workspace || !values["prompt-file"]) {
      throw new Error("--harness, --model, --workspace and --prompt-file are required");
    }
    const workspaceDir = resolve(values.workspace);
    const sessionDir = resolve(values["session-dir"] ?? `${workspaceDir}.session`);
    mkdirSync(sessionDir, { recursive: true });
    const res = await runHarnessSession({
      harness: values.harness as HarnessId,
      model: resolveModel(values.model).id,
      skills: values.skills ?? "none",
      workspaceDir,
      sessionDir,
      prompt: readFileSync(values["prompt-file"], "utf8"),
      budget: {
        maxWallMs: Math.max(1, Number.parseFloat(values["max-minutes"] ?? "30")) * 60_000,
        ...(values["max-turns"] ? { maxTurns: Number.parseInt(values["max-turns"], 10) } : {}),
        ...(values["max-usd"] ? { maxCostUsd: Number.parseFloat(values["max-usd"]) } : {}),
      },
      isolation: values.isolation as "auto" | "home" | "flags",
      skillsOptions: {
        cacheDir: resolve(values["cache-dir"] ?? ".flare-bench-work/skills-cache"),
      },
      env: recorderEnv({ logFile: join(sessionDir, "cli.jsonl"), offline: true }),
    });
    const cli = analyzeCliUsage(readCliLog(join(sessionDir, "cli.jsonl")));
    const { parsed, ...summary } = res;
    const report = {
      ...summary,
      session: parsed.session,
      skillFilesRead: parsed.skillFilesRead,
      reportedTurns: parsed.reportedTurns,
      cli,
    };
    if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    if (!res.valid) process.exitCode = 2;
    return;
  }

  if (group === "harness" && sub === "parse") {
    const { values } = parseArgs({
      args: rest,
      options: {
        harness: { type: "string" },
        transcript: { type: "string" },
        skills: { type: "string" },
        model: { type: "string" },
        "cache-dir": { type: "string" },
      },
    });
    const adapter = getHarnessAdapter((values.harness ?? "") as HarnessId);
    if (!adapter) throw new Error(`--harness must be one of: ${listHarnessAdapters().map((a) => a.id).join(", ")}`);
    if (!values.transcript) throw new Error("--transcript is required");
    const parsed = adapter.parseTranscript(readFileSync(values.transcript, "utf8"), {
      ...(values.model ? { model: resolveModel(values.model).id } : {}),
    });
    const audit = values.skills
      ? auditArm(
          parsed.session,
          armExpectationFor(
            resolveSkillsVariant(values.skills, {
              cacheDir: resolve(values["cache-dir"] ?? ".flare-bench-work/skills-cache"),
            }),
          ),
        )
      : undefined;
    console.log(JSON.stringify({ ...parsed, ...(audit ? { audit } : {}) }, null, 2));
    return;
  }

  if (group === "skills" && sub === "resolve") {
    const { values } = parseArgs({
      args: rest,
      options: {
        variant: { type: "string", default: "cloudflare" },
        "cache-dir": { type: "string" },
      },
    });
    const bundles = resolveSkillsVariant(values.variant ?? "cloudflare", {
      cacheDir: resolve(values["cache-dir"] ?? ".flare-bench-work/skills-cache"),
    });
    console.log(
      JSON.stringify(
        bundles.map((b) => ({
          id: b.source.id,
          dir: b.dir,
          ref: b.ref,
          pinned: SKILL_BUNDLES[b.source.id].ref,
          verified: b.verified,
          skills: b.skillNames.length,
        })),
        null,
        2,
      ),
    );
    return;
  }

  if (group === "migrate" && sub === "list") {
    for (const f of FRAMEWORK_SPECS) {
      console.log(
        `${f.id.padEnd(20)} [${f.migrationMode}] ${f.name} (${f.generatorPackage})`,
      );
    }
    return;
  }

  if (group === "migrate" && sub === "run") {
    const { values } = parseArgs({
      args: rest,
      options: {
        frameworks: { type: "string", default: "all" },
        docker: { type: "boolean", default: false },
        "refresh-cf": { type: "boolean", default: false },
        retries: { type: "string", default: "1" },
        concurrency: { type: "string", default: "2" },
        upload: { type: "string" },
        out: { type: "string" },
        markdown: { type: "string" },
      },
    });

    const fwIds =
      values.frameworks && values.frameworks !== "all"
        ? values.frameworks
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

    const concurrency = Number(values.concurrency) || 2;
    const retryFailedCount = Math.max(0, Number.parseInt(values.retries ?? "1", 10) || 0);
    const summary = values.docker
      ? await runMigrationInDocker(fwIds, {
          refreshCfLatest: values["refresh-cf"],
          retryFailedCount,
          concurrency,
          buildIfMissing: true,
          onEvent: logEvent,
        })
      : await runMigrationMatrix(fwIds, {
          refreshCfLatest: values["refresh-cf"],
          retryFailedCount,
          concurrency,
          onEvent: logEvent,
        });

    const report = buildMigrationReport(summary);
    if (values.out) writeFileSync(values.out, report.json);
    if (values.markdown) writeFileSync(values.markdown, report.markdown);
    if (values.upload) {
      await uploadResult(values.upload, "/api/migrate/runs/ingest", summary);
    }

    console.log(report.markdown);
    return;
  }

  if (group === "remote") {
    const { values } = parseArgs({
      args: rest,
      options: {
        url: { type: "string" },
        task: { type: "string" },
        provider: { type: "string", default: "reference" },
        model: { type: "string", default: "cloudflare-reference-v1" },
        frameworks: { type: "string" },
        retries: { type: "string", default: "1" },
        force: { type: "boolean", default: false },
      },
    });
    if (!values.url) throw new Error("--url is required");
    const base = values.url.replace(/\/$/, "");
    const retryFailedCount = Math.max(1, Number.parseInt(values.retries ?? "1", 10) || 1);

    if (sub === "status") {
      const [health, lb, mig, rel] = await Promise.all([
        fetch(`${base}/api/health`).then((r) => r.json()),
        fetch(`${base}/api/leaderboard`).then((r) => r.json()),
        fetch(`${base}/api/migrate/runs/latest`).then((r) => r.json()),
        fetch(`${base}/api/releases`).then((r) => r.json()),
      ]);
      console.log(
        JSON.stringify({ health, leaderboard: lb, latestMigration: mig, releases: rel }, null, 2),
      );
      return;
    }

    if (sub === "check-release") {
      const r = await fetch(`${base}/api/releases/check`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          force: values.force,
          retryFailedCount,
        }),
      });
      console.log(JSON.stringify(await r.json(), null, 2));
      return;
    }

    if (sub === "trigger-eval") {
      const taskIds =
        values.task && values.task !== "all"
          ? values.task.split(",").map((s) => s.trim())
          : undefined;
      const r = await fetch(`${base}/api/eval/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: values.provider,
          model: values.model,
          taskIds,
          retryFailedCount,
        }),
      });
      console.log(JSON.stringify(await r.json(), null, 2));
      return;
    }

    if (sub === "trigger-migrate") {
      const frameworkIds =
        values.frameworks && values.frameworks !== "all"
          ? values.frameworks.split(",").map((s) => s.trim())
          : undefined;
      const r = await fetch(`${base}/api/migrate/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ frameworkIds, triggeredBy: "cli", retryFailedCount }),
      });
      console.log(JSON.stringify(await r.json(), null, 2));
      return;
    }
  }

  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
