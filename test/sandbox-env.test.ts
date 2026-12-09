import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLOUDFLARE_CREDENTIAL_VARS,
  sandboxedEnv,
  UNREACHABLE_API_BASE_URL,
} from "@flare-bench/core";
import { hostSandboxEnv } from "@flare-bench/eval-harness";

const operator = {
  PATH: "/usr/bin",
  HOME: "/operator",
  CLOUDFLARE_API_TOKEN: "real-token",
  CLOUDFLARE_ACCOUNT_ID: "acct",
  CF_API_KEY: "legacy-key",
  CLOUDFLARE_API_BASE_URL: "https://api.cloudflare.com/client/v4",
  XDG_CONFIG_HOME: "/operator/.config",
  ANTHROPIC_API_KEY: "sk-model",
  GITHUB_TOKEN: "gh",
  NPM_CONFIG_REGISTRY: "https://registry.example",
  UNSET: undefined,
};

describe("sandboxedEnv", () => {
  it("removes every Cloudflare credential and points cf at nothing", () => {
    const env = sandboxedEnv({ base: operator, configDir: "/tmp/empty" });
    for (const key of CLOUDFLARE_CREDENTIAL_VARS) expect(env[key]).toBeUndefined();
    expect(env.XDG_CONFIG_HOME).toBe("/tmp/empty");
    expect(env.CLOUDFLARE_API_BASE_URL).toBe(UNREACHABLE_API_BASE_URL);
    expect(env.CF_SEND_TELEMETRY).toBe("false");
    expect(env.DO_NOT_TRACK).toBe("1");
    expect("UNSET" in env).toBe(false);
  });

  it("keeps what processes legitimately need", () => {
    const env = sandboxedEnv({ base: operator, configDir: "/tmp/empty" });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/operator");
    expect(env.NPM_CONFIG_REGISTRY).toBe("https://registry.example");
    // An agent CLI needs its model key unless the caller asks to strip secrets.
    expect(env.ANTHROPIC_API_KEY).toBe("sk-model");
  });

  it("strips other credentials for commands run on an agent's behalf", () => {
    const env = sandboxedEnv({
      base: operator,
      configDir: "/tmp/empty",
      stripSecrets: true,
      extra: { FLARE_BENCH_CLI_LOG: "/tmp/cli.jsonl" },
    });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.FLARE_BENCH_CLI_LOG).toBe("/tmp/cli.jsonl");
  });

  it("lets the caller's extras win, so a session can supply its own token", () => {
    const env = sandboxedEnv({
      base: operator,
      configDir: "/tmp/empty",
      extra: { CLOUDFLARE_API_TOKEN: "flare-bench-offline" },
    });
    expect(env.CLOUDFLARE_API_TOKEN).toBe("flare-bench-offline");
  });
});

describe("hostSandboxEnv", () => {
  it("provides an existing, empty config directory by default", () => {
    const env = hostSandboxEnv();
    expect(existsSync(env.XDG_CONFIG_HOME)).toBe(true);
    expect(env.XDG_CONFIG_HOME).not.toBe(process.env.XDG_CONFIG_HOME ?? "");
    expect(hostSandboxEnv().XDG_CONFIG_HOME).toBe(env.XDG_CONFIG_HOME);
  });
});
