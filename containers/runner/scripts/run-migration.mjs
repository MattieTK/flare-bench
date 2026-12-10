import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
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

let resolvedCfBin;

if (values["cf-version"] || values["refresh-cf"]) {
  const pkgSpec = values["cf-version"] ? `cf@${values["cf-version"]}` : "cf@latest";
  const cfRoot = "/tmp/flare-bench-cf-cli";
  const cfPrefix = join(cfRoot, "dlx-cf");
  rmSync(cfRoot, { recursive: true, force: true });
  mkdirSync(cfPrefix, { recursive: true });

  const installArgs = [
    "install",
    "--prefix",
    cfPrefix,
    "--no-save",
    "--no-audit",
    "--no-fund",
    pkgSpec,
  ];
  let inst = spawnSync("npm", installArgs, { cwd: cfPrefix, encoding: "utf8" });
  if (inst.status !== 0) {
    inst = spawnSync("npm", installArgs, { cwd: cfPrefix, encoding: "utf8" });
  }

  const binDir = join(cfPrefix, "node_modules", ".bin");
  resolvedCfBin = join(binDir, "cf");
  process.env.PATH = process.env.PATH ? `${binDir}:${process.env.PATH}` : binDir;

  let installedVer = "unknown";
  if (inst.status === 0 && existsSync(resolvedCfBin)) {
    const verProc = spawnSync(resolvedCfBin, ["--version"], {
      cwd: cfPrefix,
      encoding: "utf8",
      env: {
        ...process.env,
        CI: "true",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        CF_DELEGATION: "1",
      },
      timeout: 15_000,
    });
    const verText = `${verProc.stdout ?? ""}\n${verProc.stderr ?? ""}`;
    const semverMatch = verText.match(/(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)/);
    installedVer = semverMatch ? semverMatch[1] : "unknown";
  }

  const versionMismatch =
    Boolean(values["cf-version"]) && installedVer !== values["cf-version"];

  if (inst.status !== 0 || !existsSync(resolvedCfBin) || versionMismatch) {
    const detail = versionMismatch
      ? `Expected cf v${values["cf-version"]}, but ${resolvedCfBin} reported v${installedVer}`
      : `Failed installing ${pkgSpec} into ${cfPrefix} (exit ${inst.status}): ${(inst.stderr || inst.stdout || "").slice(-400)}`;
    emitEvent({
      runId,
      kind: "migration",
      timestamp: new Date().toISOString(),
      level: "error",
      stage: "setup",
      targetId: "cf-cli",
      message: detail,
    });
    throw new Error(detail);
  }

  process.env.CF_DELEGATION = "1";

  emitEvent({
    runId,
    kind: "migration",
    timestamp: new Date().toISOString(),
    level: "info",
    stage: "setup",
    targetId: "cf-cli",
    message: `Installed ${pkgSpec} -> ${resolvedCfBin} (verified v${installedVer})`,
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
  cfBin: resolvedCfBin,
  triggeredBy: "container",
  concurrency: Number(values.concurrency) || 2,
  retryFailedCount,
  onEvent: emitEvent,
});

if (values.out) {
  writeFileSync(values.out, JSON.stringify(summary, null, 2));
}

process.stdout.write(`\n__FLARE_BENCH_RESULT__:${JSON.stringify(summary)}\n`);
