/**
 * flare-bench CLI recorder — a Node preload that logs every `cf`, `wrangler`
 * and `create-cloudflare` invocation an agent makes, however it is launched
 * (npx, npm scripts, pnpm exec, node_modules/.bin, a global install).
 *
 * Activated one of two ways:
 *   NODE_OPTIONS="--require /path/to/recorder.cjs"   (container sessions)
 *   a wrapper at node_modules/cf/bin/cf that requires it  (workspace handoff)
 *
 * It writes two JSON lines per invocation to $FLARE_BENCH_CLI_LOG: a `start`
 * record immediately and an `end` record on exit. A start with no end means the
 * process was killed (the usual fate of `cf dev`).
 *
 * This file runs inside the tool being measured, so it must never change that
 * tool's behaviour: no dependencies, no thrown errors, no altered exit codes.
 */
"use strict";

(function record() {
  const FLAG = Symbol.for("flare-bench.cli-recorder");
  if (globalThis[FLAG]) return;
  globalThis[FLAG] = true;

  const logFile = process.env.FLARE_BENCH_CLI_LOG;
  if (!logFile) return;

  let fs;
  let path;
  try {
    fs = require("node:fs");
    path = require("node:path");
  } catch {
    return;
  }

  const script = process.argv[1];
  if (!script) return;
  let real = script;
  try {
    real = fs.realpathSync(script);
  } catch {
    // keep the unresolved path
  }
  const norm = real.split(path.sep).join("/");

  let tool = null;
  if (/\/node_modules\/cf\/bin\/cf(-real\.mjs)?$/.test(norm)) tool = "cf";
  else if (/\/node_modules\/wrangler\/(bin\/wrangler\.js|wrangler-dist\/cli\.js)$/.test(norm)) tool = "wrangler";
  else if (/\/node_modules\/create-cloudflare\//.test(norm)) tool = "create-cloudflare";
  if (!tool) return;

  // Sessions without a Cloudflare account must not reach one by accident (the
  // host running the benchmark may be logged in). An explicit invalid token
  // takes precedence over any stored login, so remote calls fail fast with an
  // auth error — the same thing an agent sees in a clean container.
  if (process.env.FLARE_BENCH_CF_OFFLINE === "1") {
    process.env.CLOUDFLARE_API_TOKEN = "flare-bench-offline";
    delete process.env.CLOUDFLARE_API_KEY;
    delete process.env.CLOUDFLARE_EMAIL;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    // And nowhere to send it: API calls go to a closed loopback port, so a
    // handoff session (which runs in the operator's own environment, with only
    // this wrapper in between) cannot reach the operator's account either.
    process.env.CLOUDFLARE_API_BASE_URL = "http://127.0.0.1:9/client/v4";
    process.env.CF_SEND_TELEMETRY = "false";
    process.env.WRANGLER_SEND_METRICS = "false";
    process.env.DO_NOT_TRACK = "1";
  }

  const parent = process.env.FLARE_BENCH_CLI_PARENT || null;
  const id = `${process.pid}-${Date.now().toString(36)}`;
  // Child processes (cf -> project-local cf, wrangler -> its worker process)
  // see this and are recorded as nested, so one user command counts once.
  process.env.FLARE_BENCH_CLI_PARENT = id;

  const SECRET_FLAG = /^--?(api[-_]?token|token|secret|password|api[-_]?key)$/i;
  const argv = process.argv.slice(2).map(String);
  const safeArgv = argv.map((arg, i) => {
    if (i > 0 && SECRET_FLAG.test(argv[i - 1])) return "[redacted]";
    const eq = arg.indexOf("=");
    if (eq > 0 && SECRET_FLAG.test(arg.slice(0, eq))) {
      return `${arg.slice(0, eq)}=[redacted]`;
    }
    return arg;
  });

  const append = (obj) => {
    try {
      fs.appendFileSync(logFile, JSON.stringify(obj) + "\n");
    } catch {
      // The log is best-effort; the tool must keep working without it.
    }
  };

  const startedAt = Date.now();
  append({
    v: 1,
    e: "start",
    id,
    parent,
    tool,
    argv: safeArgv,
    cwd: process.cwd(),
    script: process.env.npm_lifecycle_event || null,
    at: new Date(startedAt).toISOString(),
  });

  const TAIL = 4096;
  const tails = { stdout: "", stderr: "" };
  const tee = (stream, key) => {
    const original = stream.write;
    stream.write = function patchedWrite(chunk, encoding, cb) {
      try {
        const text =
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString(
                typeof encoding === "string" ? encoding : "utf8",
              );
        const next = tails[key] + text;
        tails[key] = next.length > TAIL ? next.slice(-TAIL) : next;
      } catch {
        // never interfere with the real write
      }
      return original.apply(this, arguments);
    };
  };
  try {
    tee(process.stdout, "stdout");
    tee(process.stderr, "stderr");
  } catch {
    // some environments expose read-only streams
  }

  process.on("exit", (code) => {
    append({
      v: 1,
      e: "end",
      id,
      exitCode: typeof code === "number" ? code : null,
      durationMs: Date.now() - startedAt,
      stdoutTail: tails.stdout,
      stderrTail: tails.stderr,
    });
  });
})();
