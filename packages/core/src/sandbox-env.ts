/**
 * Environment hygiene for every process the benchmark starts on behalf of code
 * it does not control: agent-written projects, framework generators, and the
 * `cf` commands that build, check and serve them.
 *
 * The machine running a benchmark is often a developer's, logged in to a real
 * Cloudflare account. A graded project must never be able to reach that
 * account — not through `cf` picking up a stored login, not through a token in
 * the operator's shell. A container is the real boundary; this makes host runs
 * safe by default as well.
 */

/** Variables that carry Cloudflare credentials or select an account. */
export const CLOUDFLARE_CREDENTIAL_VARS = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_EMAIL",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_ZONE_ID",
  "CLOUDFLARE_API_HEADERS",
  "CLOUDFLARE_ACCESS_CLIENT_ID",
  "CLOUDFLARE_ACCESS_CLIENT_SECRET",
  "CLOUDFLARE_AUTH_PROFILE",
  "CLOUDFLARE_CLIENT_ID",
  "CF_API_TOKEN",
  "CF_API_KEY",
  "CF_EMAIL",
  "CF_ACCOUNT_ID",
  "CF_API_BASE_URL",
  "WRANGLER_CF_AUTHORIZATION_TOKEN",
  "TUNNEL_MANAGEMENT_TOKEN",
] as const;

/**
 * API base for sandboxed `cf` runs: the discard port on loopback, which
 * nothing listens on. A command that tries the Cloudflare API fails
 * immediately with a connection error instead of reaching an account.
 */
export const UNREACHABLE_API_BASE_URL = "http://127.0.0.1:9/client/v4";

/** Names that look like credentials for anything (model providers, forges, …). */
const SECRET_NAME = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIALS)$/i;

export interface SandboxEnvOptions {
  /** Environment to start from (the operator's). */
  base: Record<string, string | undefined>;
  /**
   * Empty directory used as `XDG_CONFIG_HOME`. `cf` keeps its login and its
   * dev registry there, so a fresh directory per workspace hides the
   * operator's login and stops concurrently served projects from discovering
   * each other's Workers.
   */
  configDir: string;
  /**
   * Also drop every variable whose name looks like a credential. Use for
   * commands run on an agent's behalf; leave off for processes that are
   * themselves the agent and need their model provider key.
   */
  stripSecrets?: boolean;
  /** Variables applied last. */
  extra?: Record<string, string>;
}

/** Builds the environment for a process that must not reach a Cloudflare account. */
export function sandboxedEnv(options: SandboxEnvOptions): Record<string, string> {
  const blocked = new Set<string>(CLOUDFLARE_CREDENTIAL_VARS);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.base)) {
    if (value === undefined || blocked.has(key)) continue;
    if (options.stripSecrets && SECRET_NAME.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    CI: "true",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    XDG_CONFIG_HOME: options.configDir,
    CLOUDFLARE_API_BASE_URL: UNREACHABLE_API_BASE_URL,
    // Benchmark runs must not feed the CLI's product telemetry (which
    // includes search query text).
    CF_SEND_TELEMETRY: "false",
    WRANGLER_SEND_METRICS: "false",
    DO_NOT_TRACK: "1",
  });
  return Object.assign(env, options.extra ?? {});
}
