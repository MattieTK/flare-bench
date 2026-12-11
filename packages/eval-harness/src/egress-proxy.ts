import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import {
  egressAllows,
  egressFirewallRules,
  egressProxyEnv,
  egressRuleForUrl,
  parseEgressLog,
  parseEgressRule,
  summarizeEgress,
  type EgressEvent,
  type EgressPolicy,
  type EgressRecord,
} from "@flare-bench/core";

/**
 * The running half of a cell's egress allowlist (the policy is in
 * `@flare-bench/core`): a forward proxy for the session, and the packet
 * filter that makes it the session's only way out.
 *
 * The proxy runs in the cell's runner, which is root inside the container
 * and keeps its network. It never looks inside a connection: for HTTPS it
 * sees the host and port the client asked to be connected to, decides, and
 * then passes bytes. So what is recorded is who a session talked to and how
 * much, not what was said, and a session's credentials are not in the log.
 */

export interface EgressProxyOptions {
  policy: EgressPolicy;
  /** One JSON event a line is appended here as requests finish. */
  logFile?: string;
  /** Address to listen on. The default is loopback, which is all a session can reach. */
  host?: string;
  port?: number;
  /** How long an allowed host is given to accept a connection. */
  connectTimeoutMs?: number;
}

export interface EgressProxy {
  port: number;
  /** Every request seen so far, including tunnels still open. */
  events(): EgressEvent[];
  /** Stops listening, closes open tunnels and writes what they carried. */
  close(): Promise<void>;
}

const REFUSAL_HEADER = "x-flare-bench-egress";

function refusalBody(host: string, port: number): string {
  return `This environment does not allow connections to ${host}:${port}. Network access is limited to the services the task needs; work from what is in the project.\n`;
}

/** Splits the `host:port` of a CONNECT request. Brackets around an IPv6 literal are dropped. */
export function parseConnectTarget(target: string): { host: string; port: number } | null {
  const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(target.trim());
  if (!m) return null;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return null;
  return { host: (m[1] ?? m[2]).toLowerCase(), port };
}

/**
 * Starts the proxy. It answers two kinds of request:
 *
 * - `CONNECT host:port`, the way every HTTPS client asks a proxy for a
 *   tunnel. Allowed: connect and pass bytes both ways. Refused: `403`.
 * - a plain `GET http://host/…`, forwarded as is when the host is allowed.
 *
 * Anything else (a request for a path on the proxy itself) gets `400`.
 */
export function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  // Reject a malformed allowlist before the first request, not on it.
  for (const spec of options.policy.allow) parseEgressRule(spec);

  const { policy } = options;
  const connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
  const events: EgressEvent[] = [];
  const open = new Set<Socket>();
  const pending = new Set<() => void>();
  if (options.logFile) writeFileSync(options.logFile, "", { flag: "a" });

  const record = (event: EgressEvent): void => {
    events.push(event);
    if (options.logFile) {
      try {
        appendFileSync(options.logFile, `${JSON.stringify(event)}\n`);
      } catch {
        // The cell directory went away under us; the in-memory record stands.
      }
    }
  };

  const server: Server = createServer((req, res) => {
    let url: URL | null = null;
    try {
      url = req.url && /^http:\/\//i.test(req.url) ? new URL(req.url) : null;
    } catch {
      url = null;
    }
    if (!url) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("This is a forward proxy. Ask it for a full URL, or CONNECT host:port.\n");
      return;
    }
    const host = url.hostname.toLowerCase();
    const port = url.port ? Number(url.port) : 80;
    const at = new Date().toISOString();
    if (!egressAllows(policy, host, port)) {
      record({ at, kind: "http", host, port, allowed: false });
      res.writeHead(403, { "content-type": "text/plain", [REFUSAL_HEADER]: "refused" });
      res.end(refusalBody(host, port));
      return;
    }
    forwardHttp(req, res, url, { at, host, port });
  });

  function forwardHttp(
    req: IncomingMessage,
    res: import("node:http").ServerResponse,
    url: URL,
    base: { at: string; host: string; port: number },
  ): void {
    const headers = { ...req.headers };
    // Hop-by-hop headers are the proxy's, not the origin's.
    for (const h of ["proxy-connection", "proxy-authorization", "connection", "keep-alive"]) delete headers[h];
    let bytesUp = 0;
    let bytesDown = 0;
    let done = false;
    const finish = (error?: string): void => {
      if (done) return;
      done = true;
      pending.delete(flush);
      record({ ...base, kind: "http", allowed: true, bytesUp, bytesDown, ...(error ? { error } : {}) });
    };
    const flush = (): void => finish();
    pending.add(flush);
    const upstream = httpRequest(
      { host: base.host, port: base.port, method: req.method, path: `${url.pathname}${url.search}`, headers, timeout: connectTimeoutMs },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.on("data", (c: Buffer) => (bytesDown += c.length));
        upRes.pipe(res);
        upRes.once("end", () => finish());
        upRes.once("error", (e) => finish(e.message));
      },
    );
    upstream.once("timeout", () => upstream.destroy(new Error("timed out")));
    upstream.once("error", (e: NodeJS.ErrnoException) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(`Could not reach ${base.host}:${base.port}: ${e.code ?? e.message}\n`);
      } else {
        res.destroy();
      }
      finish(e.code ?? e.message);
    });
    req.on("data", (c: Buffer) => (bytesUp += c.length));
    req.pipe(upstream);
  }

  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const at = new Date().toISOString();
    const target = parseConnectTarget(req.url ?? "");
    client.on("error", () => undefined);
    if (!target) {
      client.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
      return;
    }
    const { host, port } = target;
    if (!egressAllows(policy, host, port)) {
      record({ at, kind: "connect", host, port, allowed: false });
      const body = refusalBody(host, port);
      client.end(
        `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n${REFUSAL_HEADER}: refused\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
      );
      return;
    }

    let bytesUp = head.length;
    let bytesDown = 0;
    let done = false;
    const upstream = connect({ host, port });
    open.add(client);
    open.add(upstream);
    const finish = (error?: string): void => {
      if (done) return;
      done = true;
      pending.delete(flush);
      open.delete(client);
      open.delete(upstream);
      record({ at, kind: "connect", host, port, allowed: true, bytesUp, bytesDown, ...(error ? { error } : {}) });
    };
    const flush = (): void => finish();
    pending.add(flush);

    upstream.setTimeout(connectTimeoutMs, () => upstream.destroy(new Error("timed out")));
    upstream.once("connect", () => {
      upstream.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      client.on("data", (c: Buffer) => (bytesUp += c.length));
      upstream.on("data", (c: Buffer) => (bytesDown += c.length));
      client.pipe(upstream);
      upstream.pipe(client);
    });
    let connected = false;
    upstream.once("connect", () => (connected = true));
    upstream.once("error", (e: NodeJS.ErrnoException) => {
      if (!connected) {
        client.end(`HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n`);
        finish(e.code ?? e.message);
      } else {
        client.destroy();
        finish();
      }
    });
    upstream.once("close", () => {
      client.destroy();
      finish();
    });
    client.once("close", () => {
      upstream.destroy();
      finish();
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("The egress proxy has no port"));
        return;
      }
      let closed: Promise<void> | null = null;
      resolve({
        port: address.port,
        events: () => [...events],
        close: () =>
          (closed ??= new Promise<void>((done) => {
            for (const socket of [...open]) socket.destroy();
            for (const flush of [...pending]) flush();
            server.close(() => done());
            server.closeAllConnections?.();
          })),
      });
    });
  });
}

/** Reads a proxy's log back into the record a result keeps. */
export function readEgressRecord(policy: EgressPolicy, logFile: string): EgressRecord {
  let text = "";
  try {
    text = readFileSync(logFile, "utf8");
  } catch {
    // No log: the proxy saw nothing, or never started.
  }
  return summarizeEgress(policy, parseEgressLog(text));
}

export interface FirewallResult {
  ok: boolean;
  /** What failed, for the error a cell is stopped with. */
  detail: string;
}

/**
 * Installs the rules that leave `user` nothing but loopback. Needs root and
 * `NET_ADMIN`, which the cell container grants when an allowlist is asked
 * for. A failure is reported, never ignored: a session that was meant to be
 * confined and is not must not run.
 */
export function installEgressFirewall(user: string): FirewallResult {
  for (const rule of egressFirewallRules(user)) {
    const res = spawnSync(rule.bin, rule.args, { encoding: "utf8", timeout: 20_000 });
    if (res.status !== 0) {
      const why = (res.stderr || res.error?.message || `exit ${res.status}`).trim().slice(0, 400);
      return { ok: false, detail: `${rule.bin} ${rule.args.join(" ")}: ${why}` };
    }
  }
  return { ok: true, detail: "installed" };
}

/**
 * The allowlist one session runs under: where its harness reaches its model,
 * and whatever the operator added. A harness pointed at a gateway is allowed
 * the gateway and not the provider's own host, so the list stays as short as
 * the run needs.
 */
export function sessionEgressPolicy(
  endpoints: Array<{ host: string; overrideEnv?: string }>,
  env: Record<string, string | undefined>,
  extra: string[] = [],
): EgressPolicy {
  const allow: string[] = [];
  for (const endpoint of endpoints) {
    const override = endpoint.overrideEnv ? env[endpoint.overrideEnv] : undefined;
    const rule = override ? egressRuleForUrl(override) : null;
    if (override && !rule) {
      throw new Error(`${endpoint.overrideEnv} is set to something that is not an http(s) URL, so the egress allowlist cannot name its host`);
    }
    allow.push(rule ?? endpoint.host);
  }
  for (const spec of extra) {
    parseEgressRule(spec);
    allow.push(spec.trim().toLowerCase());
  }
  return { mode: "allowlist", allow: [...new Set(allow)] };
}

export interface ConfinedSession {
  policy: EgressPolicy;
  /** Variables that point the session at the proxy. */
  env: Record<string, string>;
  /** Stops the proxy and returns what the session asked the network for. */
  finish(): Promise<EgressRecord>;
}

export interface ConfineOptions {
  policy: EgressPolicy;
  /** The user the session runs as; the packet filter is written for it. */
  user: string;
  logFile: string;
  /** A seam for tests. The default runs `iptables`. */
  installFirewall?: (user: string) => FirewallResult;
}

/**
 * Puts a session behind the allowlist: starts the proxy, then closes every
 * other way out for the session's user. Throws if the filter cannot be
 * installed, with the proxy stopped again, so a session never runs believing
 * it is confined when it is not.
 */
export async function confineSession(options: ConfineOptions): Promise<ConfinedSession> {
  if (options.policy.mode !== "allowlist") throw new Error("confineSession is for an allowlist");
  const proxy = await startEgressProxy({ policy: options.policy, logFile: options.logFile });
  const firewall = (options.installFirewall ?? installEgressFirewall)(options.user);
  if (!firewall.ok) {
    await proxy.close();
    throw new Error(
      `The egress allowlist could not be enforced (${firewall.detail}). It needs a cell container started with the NET_ADMIN capability and an image with iptables.`,
    );
  }
  return {
    policy: options.policy,
    env: egressProxyEnv(proxy.port),
    finish: async () => {
      await proxy.close();
      return summarizeEgress(options.policy, proxy.events());
    },
  };
}
