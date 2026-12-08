import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { evaluateAllTasks } from "../packages/eval-harness/src/index.ts";

const { values } = parseArgs({
  options: {
    "run-id": { type: "string" },
    task: { type: "string", default: "all" },
    provider: { type: "string", default: "reference" },
    model: { type: "string", default: "cloudflare-reference-v1" },
    "cli-command": { type: "string" },
    retries: { type: "string", default: "1" },
    out: { type: "string" },
  },
});

const taskIds =
  values.task && values.task !== "all"
    ? values.task
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

const retryFailedCount = Math.max(0, Number.parseInt(values.retries ?? "1", 10) || 0);

const summary = await evaluateAllTasks({
  runId: values["run-id"],
  taskIds,
  retryFailedCount,
  agent: {
    provider: values.provider ?? "reference",
    model: values.model ?? "cloudflare-reference-v1",
    cliCommand: values["cli-command"],
  },
  onEvent: (ev) => {
    process.stdout.write(`EVENT:${JSON.stringify(ev)}\n`);
  },
});

if (values.out) {
  writeFileSync(values.out, JSON.stringify(summary, null, 2));
}

process.stdout.write(`\n__FLARE_BENCH_RESULT__:${JSON.stringify(summary)}\n`);
