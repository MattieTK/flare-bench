/**
 * What a session may reach on the network.
 *
 * A cell container has a network because a session needs its model's API.
 * Left open, that network is also every documentation site, every package
 * registry and every search engine, and the arm of an experiment that runs
 * without the Cloudflare skills can fetch what the skills would have told
 * it. An allowlist makes "without skills" mean without them, and its record
 * says what each session asked the network for.
 *
 * The mechanism is two parts, both inside the cell's container (see
 * `egress-proxy.ts` in the harness):
 *
 * - a forward proxy on the container's loopback, run by the cell's runner,
 *   which connects only to hosts on the list and writes down every request,
 *   allowed or refused;
 * - a packet filter that lets the session's user reach the container's own
 *   loopback and nothing else, so the proxy is the only way out.
 *
 * The session is told about the proxy through the usual variables. A tool
 * that ignores them gets no network at all, which fails closed.
 *
 * This file is the policy and the record. It runs nothing.
 */

export type EgressMode = "open" | "allowlist";

export interface EgressPolicy {
  mode: EgressMode;
  /**
   * Hosts the proxy connects to, when the mode is `allowlist`. Each is
   * `host`, `host:port`, `.suffix` or `.suffix:port`. Without a port, 443.
   * A suffix matches any name ending in it and not the bare name.
   */
  allow: string[];
}

export const OPEN_EGRESS: EgressPolicy = { mode: "open", allow: [] };

export interface EgressRule {
  /** Lower case, no trailing dot. For a suffix rule it starts with a dot. */
  host: string;
  suffix: boolean;
  port: number;
}

const HOST_LABELS = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/;

/**
 * Reads one entry of an allowlist. Throws on anything that is not a host
 * name: an address, a wildcard, a URL. A rule that does not mean what its
 * author thought is worse than no rule.
 */
export function parseEgressRule(spec: string): EgressRule {
  const text = spec.trim().toLowerCase();
  const m = /^(\.?)([^:/\s]+?)\.?(?::(\d{1,5}))?$/.exec(text);
  if (!m) throw new Error(`Not a host for an egress allowlist: ${JSON.stringify(spec)} (expected host, host:port or .suffix)`);
  const [, dot, name, portText] = m;
  const port = portText ? Number(portText) : 443;
  if (!HOST_LABELS.test(name) || !/[a-z]/.test(name)) {
    throw new Error(`Not a host name for an egress allowlist: ${JSON.stringify(spec)} (addresses and wildcards are not accepted; use .suffix for subdomains)`);
  }
  if (port < 1 || port > 65535) throw new Error(`Not a port: ${JSON.stringify(spec)}`);
  if (dot && !name.includes(".")) {
    throw new Error(`An egress suffix must have at least two labels, got ${JSON.stringify(spec)}: ".com" would allow most of the internet`);
  }
  return { host: `${dot}${name}`, suffix: dot === ".", port };
}

/** The host of a base URL a harness was pointed at (a gateway, a proxy of the operator's), as an allowlist entry. */
export function egressRuleForUrl(url: string): string | null {
  // Parsed by hand: this package has no URL type to lean on.
  const m = /^(https?):\/\/(?:[^@/?#]*@)?([a-z0-9.-]+)(?::(\d{1,5}))?(?:[/?#]|$)/i.exec(url.trim());
  if (!m) return null;
  const port = m[3] ? Number(m[3]) : m[1].toLowerCase() === "https" ? 443 : 80;
  return `${m[2].toLowerCase()}:${port}`;
}

/** Whether the policy lets a connection to `host:port` out. Open lets everything. */
export function egressAllows(policy: EgressPolicy, host: string, port: number): boolean {
  if (policy.mode === "open") return true;
  const name = host.trim().toLowerCase().replace(/\.$/, "");
  return policy.allow.some((spec) => {
    const rule = parseEgressRule(spec);
    if (rule.port !== port) return false;
    return rule.suffix ? name.endsWith(rule.host) && name.length > rule.host.length : name === rule.host;
  });
}

/** One request the proxy saw. */
export interface EgressEvent {
  /** ISO time the request arrived. */
  at: string;
  /** `connect` for a tunnel (HTTPS, anything over TLS), `http` for a plain request forwarded. */
  kind: "connect" | "http";
  host: string;
  port: number;
  allowed: boolean;
  /** Bytes the session sent and received through the tunnel; absent for a refusal. */
  bytesUp?: number;
  bytesDown?: number;
  /** Set when an allowed connection could not be made. */
  error?: string;
}

export interface EgressHostSummary {
  host: string;
  port: number;
  requests: number;
  bytesUp: number;
  bytesDown: number;
}

/** What a result records of a session's use of the network. */
export interface EgressRecord {
  policy: EgressPolicy;
  /** Hosts the session reached, most requests first. */
  allowed: EgressHostSummary[];
  /** Hosts it asked for and was refused, most requests first. */
  refused: Array<{ host: string; port: number; requests: number }>;
  /** Allowed connections that failed (the host was down, or did not resolve). */
  failed: number;
}

export function summarizeEgress(policy: EgressPolicy, events: EgressEvent[]): EgressRecord {
  const allowed = new Map<string, EgressHostSummary>();
  const refused = new Map<string, { host: string; port: number; requests: number }>();
  let failed = 0;
  for (const e of events) {
    const key = `${e.host}:${e.port}`;
    if (!e.allowed) {
      const r = refused.get(key) ?? { host: e.host, port: e.port, requests: 0 };
      r.requests++;
      refused.set(key, r);
      continue;
    }
    if (e.error) failed++;
    const a = allowed.get(key) ?? { host: e.host, port: e.port, requests: 0, bytesUp: 0, bytesDown: 0 };
    a.requests++;
    a.bytesUp += e.bytesUp ?? 0;
    a.bytesDown += e.bytesDown ?? 0;
    allowed.set(key, a);
  }
  const byRequests = <T extends { requests: number; host: string }>(a: T, b: T) => b.requests - a.requests || a.host.localeCompare(b.host);
  return {
    policy,
    allowed: [...allowed.values()].sort(byRequests),
    refused: [...refused.values()].sort(byRequests),
    failed,
  };
}

/** Reads a proxy log (one JSON event a line), skipping anything that is not one. */
export function parseEgressLog(text: string): EgressEvent[] {
  const events: EgressEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Partial<EgressEvent>;
      if (typeof e.host === "string" && typeof e.port === "number" && typeof e.allowed === "boolean") {
        events.push({ at: String(e.at ?? ""), kind: e.kind === "http" ? "http" : "connect", ...e } as EgressEvent);
      }
    } catch {
      // A line cut short by a kill.
    }
  }
  return events;
}

/**
 * The variables that tell a session where the proxy is.
 *
 * Both spellings, because tools differ in which they read. `NO_PROXY` keeps
 * the session's own servers (the app it is building, on loopback) off the
 * proxy. `NODE_USE_ENV_PROXY` makes Node's own `fetch` and `https` honour
 * the others, which they do not by default.
 */
export function egressProxyEnv(port: number): Record<string, string> {
  const url = `http://127.0.0.1:${port}`;
  const local = "localhost,127.0.0.1,::1";
  return {
    HTTPS_PROXY: url,
    https_proxy: url,
    HTTP_PROXY: url,
    http_proxy: url,
    ALL_PROXY: url,
    all_proxy: url,
    NO_PROXY: local,
    no_proxy: local,
    NODE_USE_ENV_PROXY: "1",
  };
}

/**
 * The packet-filter rules that leave one user nothing but the container's
 * own loopback, as `iptables` argument lists, in order.
 *
 * Loopback stays because the session's own servers are there (the app it is
 * building, on whatever address it binds) and so is the proxy. One loopback
 * address is taken away first: on a user-defined Docker network the resolver
 * listens at 127.0.0.11, and a name looked up is a message sent. The session
 * resolves nothing itself; the proxy resolves the names it allows.
 *
 * Rules are by owner, so the runner (root) keeps its network, and everything
 * the session starts, as the session's user, has none. Installing them takes
 * `NET_ADMIN`; the session has no capabilities and cannot remove them.
 */
export function egressFirewallRules(user: string): Array<{ bin: "iptables" | "ip6tables"; args: string[] }> {
  if (!/^[a-z_][a-z0-9_-]*$/.test(user)) throw new Error(`Not a user name: ${JSON.stringify(user)}`);
  const owner = ["-m", "owner", "--uid-owner", user];
  return [
    { bin: "iptables", args: ["-A", "OUTPUT", ...owner, "-d", "127.0.0.11/32", "-j", "REJECT"] },
    { bin: "iptables", args: ["-A", "OUTPUT", ...owner, "-o", "lo", "-j", "ACCEPT"] },
    { bin: "iptables", args: ["-A", "OUTPUT", ...owner, "-j", "REJECT"] },
    { bin: "ip6tables", args: ["-A", "OUTPUT", ...owner, "-o", "lo", "-j", "ACCEPT"] },
    { bin: "ip6tables", args: ["-A", "OUTPUT", ...owner, "-j", "REJECT"] },
  ];
}

/** The capability a container needs for its runner to install those rules. */
export const EGRESS_FIREWALL_CAPABILITY = "NET_ADMIN";

/** One line for a report: what a session reached and what it was refused. */
export function describeEgress(record: EgressRecord): string {
  if (record.policy.mode === "open") return "network open, not recorded";
  const reached = record.allowed.map((a) => `${a.host} ×${a.requests}`).join(", ") || "nothing";
  const refused = record.refused.map((r) => `${r.host}${r.port === 443 ? "" : `:${r.port}`} ×${r.requests}`).join(", ");
  return `reached ${reached}${refused ? `; refused ${refused}` : "; nothing refused"}${record.failed ? `; ${record.failed} allowed connection(s) failed` : ""}`;
}
