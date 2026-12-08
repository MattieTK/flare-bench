#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  EVAL_TASKS,
  FRAMEWORK_SPECS,
  type AgentProvider,
  type LiveRunEvent,
} from "@flare-bench/core";
import {
  evaluateAllTasks,
  evaluateTasksInDocker,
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

  migrate list
  migrate run [--frameworks <comma-ids|all>] [--docker] [--refresh-cf] [--retries <n>] [--concurrency <n>] [--upload <workerUrl>] [--out <file>] [--markdown <file>]

  remote trigger-eval --url <workerUrl> [--task <id|all>] [--provider <p>] [--model <m>] [--retries <n>]
  remote trigger-migrate --url <workerUrl> [--frameworks <comma-ids|all>] [--retries <n>]
  remote check-release --url <workerUrl> [--force]
  remote status --url <workerUrl>
`);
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
