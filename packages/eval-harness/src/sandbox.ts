import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxedEnv } from "@flare-bench/core";

let processConfigDir: string | null = null;

/** An empty cf config directory for this process, removed at exit. */
function defaultConfigDir(): string {
  if (!processConfigDir) {
    const dir = mkdtempSync(join(tmpdir(), "flare-bench-cf-config-"));
    processConfigDir = dir;
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  return processConfigDir;
}

export interface HostSandboxOptions {
  /** Private cf config directory (created if missing). Defaults to one per process. */
  configDir?: string;
  stripSecrets?: boolean;
  extra?: Record<string, string>;
}

/**
 * The environment for anything the harness runs against a workspace it does
 * not control. See `sandboxedEnv` in core for what it removes and why.
 */
export function hostSandboxEnv(options: HostSandboxOptions = {}): Record<string, string> {
  const configDir = options.configDir ?? defaultConfigDir();
  mkdirSync(configDir, { recursive: true });
  return sandboxedEnv({
    base: process.env,
    configDir,
    stripSecrets: options.stripSecrets,
    extra: options.extra,
  });
}
