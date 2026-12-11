#!/usr/bin/env node
// Stand-in for a harness CLI in tests. Behaviour is driven by env vars so the
// session runner can be exercised without a model call:
//   FAKE_TRANSCRIPT   file whose contents are written to stdout
//   FAKE_SLEEP_MS     keep running this long after writing (timeout tests)
//   FAKE_ENV_DUMP     file to write the received environment + argv into
//   FAKE_RUN          shell command to run in the working directory first
//   FAKE_EXIT         exit code (default 0)
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

if (process.argv.includes("--version")) {
  console.log("9.9.9 (Fake Harness)");
  process.exit(0);
}
if (process.env.FAKE_ENV_DUMP) {
  writeFileSync(
    process.env.FAKE_ENV_DUMP,
    JSON.stringify({
      env: process.env,
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      uid: process.getuid?.() ?? null,
    }),
  );
}
if (process.env.FAKE_RUN) {
  spawnSync("sh", ["-c", process.env.FAKE_RUN], { stdio: ["ignore", "ignore", "inherit"] });
}
if (process.env.FAKE_TRANSCRIPT) {
  process.stdout.write(readFileSync(process.env.FAKE_TRANSCRIPT, "utf8"));
}
const sleep = Number(process.env.FAKE_SLEEP_MS ?? 0);
if (sleep > 0) {
  // Ignore the polite interrupt so the hard kill path is exercised too.
  if (process.env.FAKE_IGNORE_SIGINT === "1") process.on("SIGINT", () => {});
  await new Promise((r) => setTimeout(r, sleep));
}
process.exit(Number(process.env.FAKE_EXIT ?? 0));
