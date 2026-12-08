import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { runMigrationMatrix } from "../packages/migration-bench/src/index.ts";

const { values } = parseArgs({
  options: {
    "run-id": { type: "string" },
    frameworks: { type: "string" },
    "refresh-cf": { type: "boolean", default: false },
    "cf-version": { type: "string" },
    retries: { type: "string", default: "1" },
    concurrency: { type: "string", default: "2" },
    out: { type: "string" },
  },
});

const runId = values["run-id"] ?? `mig-${Date.now()}`;
const emitEvent = (ev) => {
  process.stdout.write(`EVENT:${JSON.stringify(ev)}\n`);
};

if (values["cf-version"] || values["refresh-cf"]) {
  const pkgSpec = values["cf-version"] ? `cf@${values["cf-version"]}` : "cf@latest";
  const inst = spawnSync("npm", ["install", "-g", pkgSpec], {
    encoding: "utf8",
  });
  emitEvent({
    runId,
    kind: "migration",
    timestamp: new Date().toISOString(),
    level: inst.status === 0 ? "info" : "warn",
    stage: "setup",
    targetId: "cf-cli",
    message:
      inst.status === 0
        ? `Installed ${pkgSpec} inside container runner`
        : `Failed installing ${pkgSpec} (exit ${inst.status}): ${(inst.stderr || inst.stdout || "").slice(-300)}`,
  });
}

const frameworkIds =
  values.frameworks && values.frameworks !== "all"
    ? values.frameworks
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

const retryFailedCount = Math.max(0, Number.parseInt(values.retries ?? "1", 10) || 0);

const summary = await runMigrationMatrix(frameworkIds, {
  runId,
  triggeredBy: "container",
  concurrency: Number(values.concurrency) || 2,
  retryFailedCount,
  onEvent: emitEvent,
});

if (values.out) {
  writeFileSync(values.out, JSON.stringify(summary, null, 2));
}

process.stdout.write(`\n__FLARE_BENCH_RESULT__:${JSON.stringify(summary)}\n`);
