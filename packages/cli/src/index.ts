#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  analyzeCliUsage,
  auditArm,
  CELL_AGENT_USER,
  CELL_IMAGE_PINS,
  cellImageTag,
  DEFAULT_CELL_LIMITS,
  dockerRunArgs,
  harnessPackages,
  compareAxis,
  resolveAxisValue,
  DEFAULT_HELP_CHECK_ROOTS,
  mergeCellResults,
  baseTasks,
  EVAL_TASKS,
  expandMatrix,
  FRAMEWORK_SPECS,
  HARNESS_SPECS,
  REFERENCE_BASELINES,
  renderEfficiencyResult,
  renderExperimentReport,
  renderHelpCheck,
  renderSessionSummaries,
  gradingOf,
  likeForLike,
  verdictOf,
  summarizeHelpCheck,
  resolveModel,
  SKILLS_VARIANTS,
  type AgentProvider,
  type CellResult,
  type ComparisonAxis,
  type EvalTaskResult,
  type EgressPolicy,
  type ExperimentCell,
  type ExperimentMatrix,
  type HandoffReport,
  type HarnessId,
  type LiveRunEvent,
  referenceProblems,
  OPEN_EGRESS,
  parseEgressRule,
} from "@flare-bench/core";
import {
  armExpectationFor,
  cellPaths,
  collectCellResults,
  cellImageContextDigest,
  cellImageContextFiles,
  checkEgressConfinement,
  checkSessionIsolation,
  containerCellRunner,
  dockerAvailable,
  dockerExec,
  ensureCellImage,
  exportCell,
  taskDepsManifest,
  evaluateAllTasks,
  evaluateTasksInDocker,
  getHarnessAdapter,
  gradeHandoffCell,
  planRegrade,
  regradeCell,
  listHarnessAdapters,
  calibratedTaskIds,
  checkHelp,
  hostCliRun,
  calibrateTask,
  measureReferenceBaseline,
  renderCalibration,
  probeHarnessVersion,
  readCliLog,
  recorderEnv,
  renderBaselinesModule,
  resolveSkillsVariant,
  runCell,
  runHarnessSession,
  runMatrix,
  SKILL_BUNDLES,
  stageCell,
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
  eval calibrate [--task <id|all>] [--solution <id>]... [--out <file>]   Grade solutions with a known verdict; fails if the grader disagrees
  eval efficiency --file <eval-summary.json> [--task <id>]      Print the projected bill and findings of a run

  matrix axes
  matrix plan [--id <name>] [--tasks <ids|all>] [--harnesses <ids>] [--models <ids|aliases>] [--skills <ids>] [--trials <n>] [--seed <n>] [--max-minutes <n>] [--out <file>]
  matrix run --plan <plan.json> [--work <dir>] [--only <text>] [--cell <id>]... [--concurrency <n>] [--limit <n>] [--isolation auto|home|flags]
             [--container [--cpus <n>] [--memory-mb <n>] [--network <name>] [--pass-env <NAME>]... [--mount <src>:<dst>]... [--rebuild-image]]
             [--bin <harness>=<path>]... [--session-env <KEY>=<VALUE>]...
             [--egress allowlist [--egress-allow <host[:port]|.suffix>]...]     With --container: sessions reach their model's API and the hosts given, nothing else
  matrix image [--build] [--rebuild] [--harnesses <ids>] [--check]    The cell image for this checkout: tag, pins, whether it exists
  matrix stage --plan <plan.json> --cell <id> [--work <dir>]          Stage a cell without running it (handoff)
  matrix grade --cell-dir <dir> [--wall-ms <n> --turns <n> --tool-calls <n> --total-tokens <n> --cost-usd <x> --driver <text> --summary-file <file>]
  matrix regrade --work <dir> [--all [--until <n>]] [--only passed|not-passed] [--cell <text>]... [--limit <n>] [--budget-min <n>] [--dry-run]
  matrix collect --work <dir> [--out <results.json>]
  matrix report --in <results.json>... [--compare <axis>:<baseline>:<treatment>]... [--summaries] [--out <file>]

  cli analyze --log <cli.jsonl> [--session-start <iso>]
  cli help-check [--roots <cmd,cmd>] [--project <dir>] [--bin <path>] [--depth <n>] [--out <report.json>] [--md <report.md>]
                                                                    Try every flag each command's help lists, with --dry-run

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

/** The checkout this CLI is running from. */
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

/** Parses repeated `key=value` flags. */
function parsePairs(values: string[] | undefined, flag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of values ?? []) {
    const eq = item.indexOf("=");
    if (eq <= 0) throw new Error(`${flag} takes <name>=<value>, got "${item}"`);
    out[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return out;
}

/**
 * Reads `--egress` and `--egress-allow`. Extra hosts without the allowlist
 * would be silently meaningless, so they are an error.
 */
function parseEgress(mode: string | undefined, allow: string[] | undefined): EgressPolicy {
  const hosts = allow ?? [];
  if (mode !== undefined && mode !== "open" && mode !== "allowlist") {
    throw new Error(`--egress takes "open" or "allowlist", got "${mode}"`);
  }
  if (mode !== "allowlist") {
    if (hosts.length > 0) throw new Error("--egress-allow only means something with --egress allowlist");
    return OPEN_EGRESS;
  }
  for (const host of hosts) parseEgressRule(host);
  return { mode: "allowlist", allow: hosts };
}

function parseHarnessList(value: string | undefined): HarnessId[] | undefined {
  if (!value) return undefined;
  const ids = value.split(",").map((s) => s.trim()).filter(Boolean) as HarnessId[];
  harnessPackages(ids); // throws on a harness with no pinned CLI
  return ids;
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
        `${t.id.padEnd(26)} [${t.difficulty}] ${t.variantOf ? `variant of ${t.variantOf}: the brief differs, the grading does not` : t.primitives.join(", ")}`,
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
        : // A variant differs only in its brief; its reference is its base task's.
          (sub === "verify-reference" ? baseTasks() : EVAL_TASKS).map((t) => t.id);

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
    if (sub === "verify-reference") {
      // A reference that fails, or a grader that reads something its task's
      // contract never declared, is a defect in the benchmark itself.
      const results = summary.results ?? [];
      const problems = referenceProblems(results);
      for (const problem of problems) console.error(`verify-reference: ${problem}`);
      if (problems.length) process.exitCode = 1;
      else console.error(`verify-reference: ${results.length} reference(s) pass and every grader read is declared`);
    }
    return;
  }

  if (group === "eval" && sub === "calibrate") {
    const { values } = parseArgs({
      args: rest,
      options: {
        task: { type: "string", default: "all" },
        solution: { type: "string", multiple: true },
        out: { type: "string" },
      },
    });
    const taskIds = values.task && values.task !== "all" ? csv(values.task) : calibratedTaskIds();
    const outcomes = [];
    for (const taskId of taskIds) {
      outcomes.push(...(await calibrateTask(taskId, { only: values.solution, onEvent: logEvent })));
    }
    if (values.out) writeFileSync(values.out, JSON.stringify(outcomes, null, 2));
    console.log(renderCalibration(outcomes));
    const disagreements = outcomes.filter((o) => o.problems.length > 0).length;
    console.log(
      disagreements
        ? `calibrate: the grader disagrees with ${disagreements} of ${outcomes.length} known verdicts`
        : `calibrate: the grader agrees with all ${outcomes.length} known verdicts`,
    );
    if (disagreements || outcomes.length === 0) process.exitCode = 1;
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
    const scaled = baseTasks().filter((t) => t.scale).map((t) => t.id);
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

  if (group === "matrix" && (sub === "run" || sub === "stage")) {
    const { values } = parseArgs({
      args: rest,
      options: {
        plan: { type: "string" },
        work: { type: "string" },
        cell: { type: "string", multiple: true },
        only: { type: "string" },
        concurrency: { type: "string", default: "1" },
        limit: { type: "string" },
        isolation: { type: "string", default: "auto" },
        "cache-dir": { type: "string" },
        out: { type: "string" },
        bin: { type: "string", multiple: true },
        "session-env": { type: "string", multiple: true },
        container: { type: "boolean", default: false },
        cpus: { type: "string" },
        "memory-mb": { type: "string" },
        network: { type: "string" },
        "pass-env": { type: "string", multiple: true },
        mount: { type: "string", multiple: true },
        "image-harnesses": { type: "string" },
        "rebuild-image": { type: "boolean", default: false },
        egress: { type: "string", default: "open" },
        "egress-allow": { type: "string", multiple: true },
      },
    });
    if (!values.plan) throw new Error("--plan <plan.json> is required (see `matrix plan --out`)");
    const egress = parseEgress(values.egress, values["egress-allow"]);
    if (egress.mode === "allowlist" && sub === "run" && !values.container) {
      throw new Error(
        "--egress allowlist needs --container: the allowlist is enforced by a packet filter inside the cell's container, written for the user the session runs as.",
      );
    }
    const plan = JSON.parse(readFileSync(resolve(values.plan), "utf8")) as {
      matrix: ExperimentMatrix;
      cells: ExperimentCell[];
    };
    const workRoot = resolve(values.work ?? join(".flare-bench-work", "matrix", plan.matrix.id));
    mkdirSync(workRoot, { recursive: true });
    const wanted = new Set(values.cell ?? []);
    const cells = plan.cells.filter(
      (c) =>
        (wanted.size === 0 || wanted.has(c.id)) && (!values.only || c.id.includes(values.only)),
    );
    if (cells.length === 0) throw new Error("No cell in the plan matches --cell / --only");
    const options = {
      workRoot,
      skillsOptions: {
        cacheDir: resolve(values["cache-dir"] ?? ".flare-bench-work/skills-cache"),
      },
      isolation: values.isolation as "auto" | "home" | "flags",
      onEvent: logEvent,
      bins: parsePairs(values.bin, "--bin") as Partial<Record<HarnessId, string>>,
      // Not for secrets: these values are visible in process listings. A
      // credential the harness needs is passed by name with --pass-env.
      sessionEnv: parsePairs(values["session-env"], "--session-env"),
    };

    if (sub === "stage") {
      // Stage without running anything: for handoff drivers and for inspecting
      // exactly what an agent would be given.
      const staged = cells.map((cell) => stageCell(cell, options));
      console.log(
        JSON.stringify(
          staged.map((s) => ({
            cell: s.cell.id,
            cellDir: s.paths.root,
            workspace: s.paths.workspace,
            briefFile: s.paths.briefFile,
            handoffFile: s.paths.handoffFile,
            cliRecorded: s.cliRecorded,
            skillBundles: s.skillBundles,
          })),
          null,
          2,
        ),
      );
      return;
    }

    const concurrency = Number.parseInt(values.concurrency ?? "1", 10) || 1;
    let containerRunner: ReturnType<typeof containerCellRunner> | undefined;
    if (values.container) {
      if (!dockerAvailable()) throw new Error("--container needs a running Docker daemon");
      const image = await ensureCellImage({
        repoRoot: REPO_ROOT,
        harnesses: parseHarnessList(values["image-harnesses"]),
        rebuild: values["rebuild-image"],
        onLine: (line) => console.error(`[image] ${line}`),
      });
      console.error(`${image.built ? "Built" : "Using"} cell image ${image.tag}`);
      const mounts = (values.mount ?? []).map((m) => {
        const [source, target, mode] = m.split(":");
        if (!source || !target) throw new Error(`--mount takes <host path>:<container path>[:rw], got "${m}"`);
        return { source: resolve(source), target, readonly: mode !== "rw" };
      });
      containerRunner = containerCellRunner({
        image,
        planFile: resolve(values.plan),
        limits: {
          ...(values.cpus ? { cpus: Number(values.cpus) } : {}),
          ...(values["memory-mb"] ? { memoryMb: Number.parseInt(values["memory-mb"], 10) } : {}),
        },
        network: values.network,
        passEnv: values["pass-env"],
        mounts,
        egress,
        innerArgs: [
          ...(values.bin ?? []).flatMap((b) => ["--bin", b]),
          ...(values["session-env"] ?? []).flatMap((e) => ["--session-env", e]),
        ],
        onLine: (cell, line) => console.error(`[${cell.id}] ${line}`),
      });
    }
    if (concurrency > 1 && !containerRunner) {
      // Seen in the first pilot: two sessions took the same port, and one ran
      // `pkill -f workerd`, stopping every other cell's server.
      console.error(
        `warning: ${concurrency} cells at once share this host. Sessions can take each other's ports and stop each other's processes, which makes a cell fail for reasons that are not its own. Use --concurrency 1 for results you intend to compare.`,
      );
    }
    const summary = await runMatrix(cells, {
      ...options,
      ...(containerRunner ? { runCell: containerRunner } : {}),
      concurrency,
      ...(values.limit ? { limit: Number.parseInt(values.limit, 10) } : {}),
      onCell: (o) => {
        if (o.kind === "graded") {
          const r = o.result;
          console.error(
            `${r.valid === false ? "INVALID" : r.result.status.toUpperCase().padEnd(7)} ${r.cell.id}  score=${r.result.score.total}${
              r.agent ? `  ${Math.round(r.agent.wallMs / 1000)}s ${r.agent.turns} turns${r.agent.costUsd !== null ? ` $${r.agent.costUsd.toFixed(2)}` : ""}` : ""
            }`,
          );
        } else if (o.kind === "staged") {
          console.error(`STAGED  ${o.staged.cell.id}  brief=${o.staged.paths.briefFile}`);
        } else {
          console.error(`FAILED  ${o.cell.id}  ${o.error}`);
        }
      },
    });
    const outFile = resolve(values.out ?? join(workRoot, "results.json"));
    writeFileSync(outFile, JSON.stringify({ matrix: plan.matrix, results: summary.results }, null, 2));
    console.error(
      `${summary.results.length} graded (${summary.resumed} reused), ${summary.staged.length} awaiting handoff, ${summary.failed.length} failed, ${summary.remaining} not started. Results: ${outFile}`,
    );
    if (summary.failed.length > 0) process.exitCode = 1;
    return;
  }

  if (group === "matrix" && sub === "run-cell") {
    // What a cell container runs: one cell, start to graded result, on the
    // container's own filesystem, then an export of the cell directory.
    const { values } = parseArgs({
      args: rest,
      options: {
        plan: { type: "string" },
        cell: { type: "string" },
        work: { type: "string" },
        export: { type: "string" },
        "run-as": { type: "string" },
        "cache-dir": { type: "string" },
        bin: { type: "string", multiple: true },
        "session-env": { type: "string", multiple: true },
        egress: { type: "string", default: "open" },
        "egress-allow": { type: "string", multiple: true },
      },
    });
    if (!values.plan || !values.cell || !values.work) {
      throw new Error("matrix run-cell needs --plan, --cell and --work");
    }
    const plan = JSON.parse(readFileSync(resolve(values.plan), "utf8")) as { cells: ExperimentCell[] };
    const cell = plan.cells.find((c) => c.id === values.cell);
    if (!cell) throw new Error(`No cell "${values.cell}" in the plan`);
    const workRoot = resolve(values.work);
    mkdirSync(workRoot, { recursive: true });
    const paths = cellPaths(workRoot, cell.id);

    let exported = false;
    const exportOnce = () => {
      if (exported || !values.export) return;
      exported = true;
      const target = resolve(values.export);
      const files = exportCell(paths.root, target);
      // On a Linux host the export directory belongs to the operator; hand
      // the files to that user so they are not left owned by root.
      const owner = statSync(target);
      if (process.getuid?.() === 0 && owner.uid !== 0) {
        spawnSync("chown", ["-R", "-h", `${owner.uid}:${owner.gid}`, target]);
      }
      console.error(`Exported ${files} entries of ${cell.id}`);
    };
    process.once("SIGTERM", () => {
      try {
        exportOnce();
      } finally {
        process.exit(143);
      }
    });

    try {
      const outcome = await runCell(cell, {
        workRoot,
        skillsOptions: {
          cacheDir: resolve(values["cache-dir"] ?? ".flare-bench-work/skills-cache"),
        },
        isolation: "home",
        runAs: values["run-as"],
        bins: parsePairs(values.bin, "--bin") as Partial<Record<HarnessId, string>>,
        sessionEnv: parsePairs(values["session-env"], "--session-env"),
        egress: parseEgress(values.egress, values["egress-allow"]),
        onEvent: logEvent,
      });
      if (outcome.kind !== "graded") {
        throw new Error(`${cell.harness} cells are staged for an outside driver and cannot be run here`);
      }
      const r = outcome.result;
      console.error(`${r.valid === false ? "INVALID" : r.result.status.toUpperCase()} ${cell.id} score=${r.result.score.total}`);
    } catch (err) {
      console.error(`run-cell failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 3;
    } finally {
      exportOnce();
    }
    return;
  }

  if (group === "matrix" && sub === "check-isolation") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "run-as": { type: "string", default: CELL_AGENT_USER },
        egress: { type: "boolean", default: false },
      },
    });
    const runAs = values["run-as"] ?? CELL_AGENT_USER;
    // Two checks, two containers: the egress one changes the container's
    // packet filter and needs a network, the other runs with none.
    const report = values.egress ? await checkEgressConfinement(runAs) : checkSessionIsolation(runAs);
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (group === "matrix" && sub === "image") {
    const { values } = parseArgs({
      args: rest,
      options: {
        build: { type: "boolean", default: false },
        rebuild: { type: "boolean", default: false },
        harnesses: { type: "string" },
        check: { type: "boolean", default: false },
      },
    });
    const harnesses = parseHarnessList(values.harnesses);
    const digest = cellImageContextDigest(REPO_ROOT);
    const tag = cellImageTag(digest, harnesses);
    const exec = dockerExec();
    let image: { tag: string; imageId: string | null; built: boolean } | null = null;
    if (values.build || values.rebuild) {
      image = await ensureCellImage({
        repoRoot: REPO_ROOT,
        harnesses,
        rebuild: values.rebuild,
        onLine: (line) => console.error(`[image] ${line}`),
      });
    } else if (dockerAvailable()) {
      const res = await exec(["image", "inspect", "--format", "{{.Id}}", tag]);
      if (res.code === 0) image = { tag, imageId: res.stdout.trim(), built: false };
    }

    let isolation: unknown;
    let egressCheck: unknown;
    if (values.check) {
      if (!image) throw new Error(`Image ${tag} does not exist; add --build`);
      // Run the self-check under exactly the flags a cell gets.
      const scratch = mkdtempSync(join(tmpdir(), "flare-bench-check-"));
      try {
        const planFile = join(scratch, "plan.json");
        const outDir = join(scratch, "out");
        const skillsDir = join(scratch, "skills");
        writeFileSync(planFile, "{}");
        mkdirSync(outDir);
        mkdirSync(skillsDir);
        const res = await exec(
          dockerRunArgs({
            image: tag,
            name: `fb-check-${digest.slice(0, 10)}-${process.pid}`,
            cellId: "check",
            outDir,
            planFile,
            skillsCacheDir: skillsDir,
            limits: DEFAULT_CELL_LIMITS,
            network: "none",
            passEnv: [],
            command: ["flare-bench", "matrix", "check-isolation", "--run-as", CELL_AGENT_USER],
          }),
          { timeoutMs: 120_000 },
        );
        try {
          isolation = JSON.parse(res.stdout);
        } catch {
          throw new Error(`Isolation check produced no report (exit ${res.code}): ${res.stderr.slice(-800)}`);
        }
        if (res.code !== 0) process.exitCode = 1;
        // The same again for the egress allowlist, under the flags a confined cell gets.
        const egressRes = await exec(
          dockerRunArgs({
            image: tag,
            name: `fb-check-egress-${digest.slice(0, 10)}-${process.pid}`,
            cellId: "check",
            outDir,
            planFile,
            skillsCacheDir: skillsDir,
            limits: DEFAULT_CELL_LIMITS,
            network: "bridge",
            passEnv: [],
            confinesEgress: true,
            command: ["flare-bench", "matrix", "check-isolation", "--egress", "--run-as", CELL_AGENT_USER],
          }),
          { timeoutMs: 120_000 },
        );
        try {
          egressCheck = JSON.parse(egressRes.stdout);
        } catch {
          throw new Error(`Egress check produced no report (exit ${egressRes.code}): ${egressRes.stderr.slice(-800)}`);
        }
        if (egressRes.code !== 0) process.exitCode = 1;
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }

    console.log(
      JSON.stringify(
        {
          tag,
          exists: image !== null,
          imageId: image?.imageId ?? null,
          ...(image?.built ? { built: true } : {}),
          pins: {
            node: CELL_IMAGE_PINS.node,
            tsx: CELL_IMAGE_PINS.tsx,
            harnesses: harnessPackages(harnesses),
          },
          defaultLimits: DEFAULT_CELL_LIMITS,
          contextFiles: cellImageContextFiles(REPO_ROOT).length,
          taskDependencySets: taskDepsManifest().map((e) => ({ fingerprint: e.fingerprint, tasks: e.tasks })),
          ...(isolation ? { isolation } : {}),
          ...(egressCheck ? { egress: egressCheck } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (group === "matrix" && sub === "grade") {
    const { values } = parseArgs({
      args: rest,
      options: {
        "cell-dir": { type: "string" },
        "wall-ms": { type: "string" },
        turns: { type: "string" },
        "tool-calls": { type: "string" },
        "total-tokens": { type: "string" },
        "cost-usd": { type: "string" },
        exit: { type: "string" },
        driver: { type: "string" },
        notes: { type: "string" },
        "summary-file": { type: "string" },
        "cache-dir": { type: "string" },
      },
    });
    if (!values["cell-dir"]) throw new Error("--cell-dir <dir> is required");
    const cellDir = resolve(values["cell-dir"]);
    const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));
    // With --wall-ms the report comes from flags; otherwise the driver has
    // already written handoff.json into the cell directory.
    const report: HandoffReport | undefined =
      values["wall-ms"] !== undefined
        ? {
            wallMs: Number(values["wall-ms"]),
            turns: num(values.turns),
            toolCalls: num(values["tool-calls"]),
            totalTokens: num(values["total-tokens"]),
            costUsd: num(values["cost-usd"]),
            exit: values.exit as HandoffReport["exit"],
            driver: values.driver,
            notes: values.notes,
            summary: values["summary-file"] ? readFileSync(values["summary-file"], "utf8") : undefined,
          }
        : undefined;
    const result = await gradeHandoffCell(
      cellDir,
      {
        workRoot: join(cellDir, ".."),
        skillsOptions: {
          cacheDir: resolve(values["cache-dir"] ?? ".flare-bench-work/skills-cache"),
        },
        onEvent: logEvent,
      },
      report,
    );
    console.log(
      JSON.stringify(
        {
          cell: result.cell.id,
          status: result.result.status,
          score: result.result.score,
          failedChecks: result.result.checks.filter((c) => !c.passed).map((c) => c.id),
          costRatio: result.result.efficiency?.costRatio,
          cli: result.result.cli
            ? {
                invocations: result.result.cli.invocations,
                inventedSyntax: result.result.cli.inventedSyntax,
                wranglerCalls: result.result.cli.wranglerCalls,
              }
            : undefined,
          resultFile: join(cellDir, "result.json"),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (group === "matrix" && sub === "regrade") {
    const { values } = parseArgs({
      args: rest,
      options: {
        work: { type: "string" },
        all: { type: "boolean", default: false },
        until: { type: "string" },
        only: { type: "string" },
        cell: { type: "string", multiple: true },
        limit: { type: "string" },
        "budget-min": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        "cache-dir": { type: "string" },
      },
    });
    if (!values.work) throw new Error("--work <dir> is required");
    if (values.only !== undefined && values.only !== "passed" && values.only !== "not-passed") {
      throw new Error(`--only expects passed or not-passed, got "${values.only}"`);
    }
    if (values.until !== undefined && !values.all) {
      throw new Error("--until goes with --all: without it only cells the current grader has not graded are picked.");
    }
    const workRoot = resolve(values.work);
    const plan = planRegrade(workRoot, {
      which: values.all ? "all" : "stale",
      only: values.only as "passed" | "not-passed" | undefined,
      matching: values.cell,
      until: values.until === undefined ? undefined : Number(values.until),
    });
    // A grading takes what the last one took, and a little to install and build.
    const OVERHEAD_MS = 60_000;
    const estimate = (c: (typeof plan)[number]) => c.lastGradeMs + OVERHEAD_MS;
    const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;
    const limit = values.limit === undefined ? plan.length : Number(values.limit);
    const budgetMs =
      values["budget-min"] === undefined ? Number.POSITIVE_INFINITY : Number(values["budget-min"]) * 60_000;
    console.error(
      `${plan.length} cell(s) to grade again, about ${minutes(plan.reduce((n, c) => n + estimate(c), 0))} one at a time${
        values.all ? "" : " (those the current grader has not graded; --all for every graded cell)"
      }`,
    );
    if (values["dry-run"]) {
      for (const c of plan) {
        const last = gradingOf(c.result);
        console.log(`${c.result.cell.id}\t${verdictOf(last)}\tgraded ${last.gradedAt}\t~${minutes(estimate(c))}`);
      }
      return;
    }
    const began = Date.now();
    const done: Array<Record<string, unknown>> = [];
    let stoppedFor: "limit" | "budget" | undefined;
    for (const c of plan) {
      if (done.length >= limit) {
        stoppedFor = "limit";
        break;
      }
      // Not started unless it should finish inside the budget: a grading cut short is nothing.
      if (Date.now() - began + estimate(c) > budgetMs) {
        stoppedFor = "budget";
        break;
      }
      const before = gradingOf(c.result);
      console.error(
        `=== ${c.result.cell.id} (${done.length + 1} of ${Math.min(plan.length, limit)}), was ${verdictOf(before)}`,
      );
      let result: CellResult;
      try {
        result = await regradeCell(c.cellDir, {
          workRoot,
          skillsOptions: { cacheDir: resolve(values["cache-dir"] ?? ".flare-bench-work/skills-cache") },
          onEvent: logEvent,
        });
      } catch (err) {
        // The grader itself failed: nothing was written, the cell keeps the result it had, and the rest go on.
        const error = err instanceof Error ? err.message : String(err);
        console.error(`=== ${c.result.cell.id}: not graded (${error})`);
        done.push({ cell: c.result.cell.id, before: verdictOf(before), error });
        process.exitCode = 1;
        continue;
      }
      const after = gradingOf(result);
      const same = verdictOf(before) === verdictOf(after);
      const like = likeForLike(before, after);
      console.error(
        `=== ${c.result.cell.id}: ${verdictOf(after)}${after.monthlyUsd === undefined ? "" : `, $${after.monthlyUsd.toFixed(2)}/mo`}${
          same
            ? " (as before)"
            : like
              ? " (DIFFERS from the last grading, by the same grader on the same source)"
              : " (differs from the last grading)"
        }`,
      );
      done.push({
        cell: result.cell.id,
        gradings: (result.earlier?.length ?? 0) + 1,
        before: verdictOf(before),
        after: verdictOf(after),
        same,
        likeForLike: like,
        monthlyUsd: after.monthlyUsd,
      });
    }
    console.log(
      JSON.stringify(
        {
          graded: done.length,
          remaining: plan.length - done.length,
          ...(stoppedFor ? { stoppedFor } : {}),
          minutes: Math.round((Date.now() - began) / 6_000) / 10,
          cells: done,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (group === "matrix" && sub === "collect") {
    const { values } = parseArgs({
      args: rest,
      options: { work: { type: "string" }, out: { type: "string" } },
    });
    if (!values.work) throw new Error("--work <dir> is required");
    const results = collectCellResults(resolve(values.work));
    const body = JSON.stringify({ results }, null, 2);
    if (values.out) writeFileSync(resolve(values.out), body);
    else console.log(body);
    console.error(`${results.length} graded cell(s)`);
    return;
  }

  if (group === "matrix" && sub === "report") {
    const { values } = parseArgs({
      args: rest,
      options: {
        in: { type: "string", multiple: true },
        compare: { type: "string", multiple: true },
        summaries: { type: "boolean", default: false },
        out: { type: "string" },
      },
    });
    if (!values.in?.length) throw new Error("--in <results.json> is required");
    // More than one file reads several matrices as one set of results: a
    // task run in one and a variant of it run in another can be compared.
    const results = mergeCellResults(
      values.in.map((file) => {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as CellResult[] | { results: CellResult[] };
        return Array.isArray(parsed) ? parsed : parsed.results;
      }),
    );
    const comparisons = (values.compare ?? []).map((spec) => {
      const [axis, baseline, treatment] = spec.split(":");
      if (!["skills", "model", "harness"].includes(axis) || !baseline || !treatment) {
        throw new Error(
          `--compare expects <skills|model|harness>:<baseline>:<treatment>, got "${spec}"`,
        );
      }
      const on = axis as ComparisonAxis;
      const from = resolveAxisValue(results, on, baseline);
      const to = resolveAxisValue(results, on, treatment);
      if (from === to) throw new Error(`--compare: "${baseline}" and "${treatment}" are both ${from}`);
      return compareAxis(results, on, from, to);
    });
    const said = values.summaries ? renderSessionSummaries(results) : "";
    const markdown = renderExperimentReport(results, comparisons) + (said ? `\n${said}` : "");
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

  if (group === "cli" && sub === "help-check") {
    const { values } = parseArgs({
      args: rest,
      options: {
        roots: { type: "string", default: DEFAULT_HELP_CHECK_ROOTS.join(",") },
        project: { type: "string", default: process.cwd() },
        bin: { type: "string" },
        depth: { type: "string", default: "3" },
        out: { type: "string" },
        md: { type: "string" },
      },
    });
    const project = resolve(values.project!);
    const bin = values.bin ? resolve(values.bin) : join(project, "node_modules", ".bin", "cf");
    const run = hostCliRun({ bin, cwd: project });
    const version = (await run(["--version"])).output.trim().split("\n").pop() ?? null;
    const report = await checkHelp(run, {
      roots: values.roots!.split(",").map((r) => r.trim()).filter(Boolean),
      maxDepth: Number(values.depth),
      version,
    });
    if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
    const markdown = renderHelpCheck(report);
    if (values.md) writeFileSync(values.md, markdown);
    console.log(markdown);
    // A flag that help lists and the command refuses is a finding, and the exit code says so.
    const found = summarizeHelpCheck(report);
    if (found.refused.length || found.unmarkedRequired.length || found.wrappedNames.length) process.exitCode = 1;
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
