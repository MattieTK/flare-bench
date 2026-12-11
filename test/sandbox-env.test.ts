import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLOUDFLARE_CREDENTIAL_VARS,
  looksLikeSecret,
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

  it("strips credentials whatever they are called, and the handles that give the use of one", () => {
    const secrets = [
      "AWS_SECRET_ACCESS_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SESSION_TOKEN",
      "AZURE_CLIENT_SECRET",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "OPENAI_API_KEY",
      "GH_TOKEN",
      "NPM_TOKEN",
      "PGPASSWORD",
      "LDAP_PASSWD",
      "SENTRY_DSN",
      "DATABASE_URL",
      "SHADOW_DATABASE_URL",
      "DEPLOY_PRIVATE_KEY_PATH",
      "client_secret",
      "SSH_AUTH_SOCK",
      "SSH_AGENT_PID",
      "KUBECONFIG",
      "NETRC",
      "DOCKER_AUTH_CONFIG",
      "AWS_PROFILE",
      "NPM_CONFIG_USERCONFIG",
    ];
    const kept = [
      "PATH",
      "HOME",
      "SHELL",
      "LANG",
      "TMPDIR",
      "NODE_OPTIONS",
      "NPM_CONFIG_REGISTRY",
      "npm_config_cache",
      "PNPM_HOME",
      "TERM",
      "XDG_CACHE_HOME",
      "FLARE_BENCH_CLI_LOG",
      "FLARE_BENCH_DEV_REGISTRY",
      "CLOUDFLARE_DEV_REGISTRY_PATH",
      "DATABASE_URL_TEMPLATE_DOCS",
    ];
    for (const name of secrets) expect(looksLikeSecret(name), name).toBe(true);
    for (const name of kept) expect(looksLikeSecret(name), name).toBe(false);

    const base = Object.fromEntries([...secrets, ...kept].map((name) => [name, "x"]));
    const env = sandboxedEnv({ base, configDir: "/tmp/empty", stripSecrets: true });
    for (const name of secrets) expect(env[name], name).toBeUndefined();
    for (const name of kept) expect(env[name], name).toBe("x");
    // Without the option they are the agent's own to use.
    const agent = sandboxedEnv({ base, configDir: "/tmp/empty" });
    expect(agent.AWS_SECRET_ACCESS_KEY).toBe("x");
    expect(agent.SSH_AUTH_SOCK).toBe("x");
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
