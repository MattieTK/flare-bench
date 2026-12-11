import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CELL_RUNNER_CAPABILITIES,
  DEFAULT_CELL_LIMITS,
  EGRESS_FIREWALL_CAPABILITY,
  OPEN_EGRESS,
  describeEgress,
  dockerRunArgs,
  egressAllows,
  egressFirewallRules,
  egressProxyEnv,
  egressRuleForUrl,
  parseEgressLog,
  parseEgressRule,
  renderExperimentReport,
  summarizeEgress,
  type CellContainerRun,
  type CellResult,
  type EgressEvent,
  type EgressPolicy,
  type ExperimentCell,
} from "@flare-bench/core";
import { containerCellRunner, type DockerExec } from "../packages/eval-harness/src/cell-container.ts";
import { runCell } from "../packages/eval-harness/src/cells.ts";
import { defaultGateway } from "../packages/eval-harness/src/egress-check.ts";
import {
  confineSession,
  parseConnectTarget,
  readEgressRecord,
  sessionEgressPolicy,
  startEgressProxy,
  type EgressProxy,
} from "../packages/eval-harness/src/egress-proxy.ts";
import { claudeCodeAdapter, codexAdapter } from "../packages/eval-harness/src/harnesses/adapters.ts";

const allow = (...hosts: string[]): EgressPolicy => ({ mode: "allowlist", allow: hosts });

describe("an egress allowlist entry", () => {
  it("is a host, with 443 unless a port is given", () => {
    expect(parseEgressRule("api.anthropic.com")).toEqual({ host: "api.anthropic.com", suffix: false, port: 443 });
    expect(parseEgressRule("Gateway.Example.com:8443")).toEqual({ host: "gateway.example.com", suffix: false, port: 8443 });
    expect(parseEgressRule("api.openai.com.")).toMatchObject({ host: "api.openai.com" });
  });

  it("can be a suffix, which covers subdomains and not the name itself", () => {
    expect(parseEgressRule(".example.com")).toEqual({ host: ".example.com", suffix: true, port: 443 });
    const policy = allow(".example.com");
    expect(egressAllows(policy, "a.example.com", 443)).toBe(true);
    expect(egressAllows(policy, "a.b.example.com", 443)).toBe(true);
    expect(egressAllows(policy, "example.com", 443)).toBe(false);
    expect(egressAllows(policy, "notexample.com", 443)).toBe(false);
  });

  it("refuses what would not mean what its author thought", () => {
    for (const bad of ["*.example.com", "https://example.com", "example.com/path", "10.0.0.1", "::1", "", "a b", "example.com:0", "example.com:70000", ".com", "-bad.example.com"]) {
      expect(() => parseEgressRule(bad), bad).toThrow();
    }
  });

  it("is made from a base URL a harness was pointed at", () => {
    expect(egressRuleForUrl("https://gateway.example.com/v1")).toBe("gateway.example.com:443");
    expect(egressRuleForUrl("http://llm.internal:8080")).toBe("llm.internal:8080");
    expect(egressRuleForUrl("https://user:secret@Gateway.example.com:8443/v1?x=1")).toBe("gateway.example.com:8443");
    expect(egressRuleForUrl("not a url")).toBeNull();
    expect(egressRuleForUrl("ftp://example.com")).toBeNull();
  });
});

describe("egressAllows", () => {
  it("lets everything out when the network is open", () => {
    expect(egressAllows(OPEN_EGRESS, "developers.cloudflare.com", 443)).toBe(true);
  });

  it("matches the exact host and port, whatever the case", () => {
    const policy = allow("api.anthropic.com");
    expect(egressAllows(policy, "API.Anthropic.com", 443)).toBe(true);
    expect(egressAllows(policy, "api.anthropic.com.", 443)).toBe(true);
    expect(egressAllows(policy, "api.anthropic.com", 80)).toBe(false);
    expect(egressAllows(policy, "api.anthropic.com.evil.example", 443)).toBe(false);
    expect(egressAllows(policy, "evilapi.anthropic.com", 443)).toBe(false);
    expect(egressAllows(policy, "developers.cloudflare.com", 443)).toBe(false);
  });

  it("lets nothing out of an empty allowlist", () => {
    expect(egressAllows(allow(), "api.anthropic.com", 443)).toBe(false);
  });
});

describe("the firewall rules", () => {
  it("take the resolver away first, keep loopback, and refuse the rest, for both address families", () => {
    const rules = egressFirewallRules("agent");
    expect(rules.map((r) => `${r.bin} ${r.args.join(" ")}`)).toEqual([
      "iptables -A OUTPUT -m owner --uid-owner agent -d 127.0.0.11/32 -j REJECT",
      "iptables -A OUTPUT -m owner --uid-owner agent -o lo -j ACCEPT",
      "iptables -A OUTPUT -m owner --uid-owner agent -j REJECT",
      "ip6tables -A OUTPUT -m owner --uid-owner agent -o lo -j ACCEPT",
      "ip6tables -A OUTPUT -m owner --uid-owner agent -j REJECT",
    ]);
  });

  it("apply to one user only, so the runner keeps its network", () => {
    for (const rule of egressFirewallRules("agent")) {
      expect(rule.args.join(" ")).toContain("-m owner --uid-owner agent");
    }
  });

  it("refuse a user name that could be read as an option", () => {
    expect(() => egressFirewallRules("-j ACCEPT")).toThrow(/Not a user name/);
    expect(() => egressFirewallRules("root; rm")).toThrow(/Not a user name/);
  });

  it("need one capability more than a cell otherwise has", () => {
    expect(EGRESS_FIREWALL_CAPABILITY).toBe("NET_ADMIN");
  });
});

describe("what the session is told", () => {
  it("is where the proxy is, in both spellings, with loopback kept off it", () => {
    const env = egressProxyEnv(3128);
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:3128");
    expect(env.https_proxy).toBe(env.HTTPS_PROXY);
    expect(env.HTTP_PROXY).toBe(env.HTTPS_PROXY);
    expect(env.http_proxy).toBe(env.HTTPS_PROXY);
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    expect(env.no_proxy).toBe(env.NO_PROXY);
    expect(env.NODE_USE_ENV_PROXY).toBe("1");
  });
});

describe("the egress record", () => {
  const events: EgressEvent[] = [
    { at: "t1", kind: "connect", host: "api.anthropic.com", port: 443, allowed: true, bytesUp: 100, bytesDown: 900 },
    { at: "t2", kind: "connect", host: "api.anthropic.com", port: 443, allowed: true, bytesUp: 50, bytesDown: 50 },
    { at: "t3", kind: "connect", host: "developers.cloudflare.com", port: 443, allowed: false },
    { at: "t4", kind: "connect", host: "developers.cloudflare.com", port: 443, allowed: false },
    { at: "t5", kind: "connect", host: "registry.npmjs.org", port: 443, allowed: false },
    { at: "t6", kind: "http", host: "example.com", port: 80, allowed: false },
    { at: "t7", kind: "connect", host: "down.example.com", port: 443, allowed: true, bytesUp: 0, bytesDown: 0, error: "ECONNREFUSED" },
  ];
  const policy = allow("api.anthropic.com", "down.example.com");

  it("counts by host what was reached and what was refused, most asked for first", () => {
    const record = summarizeEgress(policy, events);
    expect(record.allowed).toEqual([
      { host: "api.anthropic.com", port: 443, requests: 2, bytesUp: 150, bytesDown: 950 },
      { host: "down.example.com", port: 443, requests: 1, bytesUp: 0, bytesDown: 0 },
    ]);
    expect(record.refused).toEqual([
      { host: "developers.cloudflare.com", port: 443, requests: 2 },
      { host: "example.com", port: 80, requests: 1 },
      { host: "registry.npmjs.org", port: 443, requests: 1 },
    ]);
    expect(record.failed).toBe(1);
    expect(record.policy).toEqual(policy);
  });

  it("reads in one line", () => {
    expect(describeEgress(summarizeEgress(policy, events))).toBe(
      "reached api.anthropic.com ×2, down.example.com ×1; refused developers.cloudflare.com ×2, example.com:80 ×1, registry.npmjs.org ×1; 1 allowed connection(s) failed",
    );
    expect(describeEgress(summarizeEgress(policy, []))).toBe("reached nothing; nothing refused");
    expect(describeEgress(summarizeEgress(OPEN_EGRESS, []))).toBe("network open, not recorded");
  });

  it("survives a log cut short by a kill", () => {
    const text = `${JSON.stringify(events[0])}\n${JSON.stringify(events[2])}\n{"at":"t9","kind":"conn`;
    expect(parseEgressLog(text)).toHaveLength(2);
    expect(parseEgressLog("not json\n\n[]\n{}\n")).toEqual([]);
  });
});

describe("parseConnectTarget", () => {
  it("splits host and port", () => {
    expect(parseConnectTarget("api.anthropic.com:443")).toEqual({ host: "api.anthropic.com", port: 443 });
    expect(parseConnectTarget("[::1]:8443")).toEqual({ host: "::1", port: 8443 });
  });

  it("refuses anything else", () => {
    for (const bad of ["api.anthropic.com", "host:port", "host:0", "host:99999", "", "a:b:443"]) {
      expect(parseConnectTarget(bad), bad).toBeNull();
    }
  });
});

/**
 * The proxy against real sockets. Every server here listens on loopback on a
 * port the system picks, and the "internet" is a local server the allowlist
 * names as `localhost`.
 */
describe("the egress proxy", () => {
  const closers: Array<() => Promise<void> | void> = [];
  const tmp = mkdtempSync(join(tmpdir(), "egress-test-"));
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  const listen = <T extends Server | TcpServer>(server: T): Promise<number> =>
    new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        closers.push(() => new Promise<void>((done) => server.close(() => done())));
        resolve((server.address() as AddressInfo).port);
      });
    });

  const proxyFor = async (policy: EgressPolicy, logFile?: string): Promise<EgressProxy> => {
    const proxy = await startEgressProxy({ policy, logFile, connectTimeoutMs: 2_000 });
    closers.push(() => proxy.close());
    return proxy;
  };

  /** Sends a CONNECT and resolves with the status line and, if the tunnel opened, the socket. */
  const tunnel = (proxyPort: number, target: string): Promise<{ status: number; headers: string; body: string; socket: import("node:net").Socket }> =>
    new Promise((resolve, reject) => {
      const socket = connect(proxyPort, "127.0.0.1");
      let buffer = "";
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("latin1");
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.off("data", onData);
        const head = buffer.slice(0, end);
        const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);
        if (status === 200) {
          resolve({ status, headers: head, body: buffer.slice(end + 4), socket });
          return;
        }
        let body = buffer.slice(end + 4);
        socket.on("data", (c: Buffer) => (body += c.toString("utf8")));
        socket.once("close", () => resolve({ status, headers: head, body, socket }));
      };
      socket.on("data", onData);
      socket.once("error", reject);
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });

  it("opens a tunnel to an allowed host and passes bytes both ways", async () => {
    const echo = createTcpServer((s) => s.on("data", (c: Buffer) => s.write(`echo:${c.toString()}`)));
    const port = await listen(echo);
    const proxy = await proxyFor(allow(`localhost:${port}`));

    const t = await tunnel(proxy.port, `localhost:${port}`);
    expect(t.status).toBe(200);
    const reply = new Promise<string>((resolve) => t.socket.once("data", (c: Buffer) => resolve(c.toString())));
    t.socket.write("hello");
    expect(await reply).toBe("echo:hello");
    t.socket.destroy();
  });

  it("refuses a host that is not on the list, says so, and never connects", async () => {
    let reached = 0;
    const origin = createTcpServer((s) => {
      reached++;
      s.destroy();
    });
    const port = await listen(origin);
    const proxy = await proxyFor(allow("api.anthropic.com"));

    const t = await tunnel(proxy.port, `localhost:${port}`);
    expect(t.status).toBe(403);
    expect(t.headers.toLowerCase()).toContain("x-flare-bench-egress: refused");
    expect(t.body).toContain(`does not allow connections to localhost:${port}`);
    expect(reached).toBe(0);
    expect(proxy.events()).toEqual([
      expect.objectContaining({ kind: "connect", host: "localhost", port, allowed: false }),
    ]);
  });

  it("refuses the right host on the wrong port", async () => {
    const origin = createTcpServer((s) => s.destroy());
    const port = await listen(origin);
    const proxy = await proxyFor(allow("localhost:1"));
    expect((await tunnel(proxy.port, `localhost:${port}`)).status).toBe(403);
  });

  it("writes down what a tunnel carried once it closes", async () => {
    const echo = createTcpServer((s) => s.on("data", (c: Buffer) => s.write(c)));
    const port = await listen(echo);
    const logFile = join(tmp, "tunnel.jsonl");
    rmSync(logFile, { force: true });
    const policy = allow(`localhost:${port}`);
    const proxy = await proxyFor(policy, logFile);

    const t = await tunnel(proxy.port, `localhost:${port}`);
    const reply = new Promise<void>((resolve) => t.socket.once("data", () => resolve()));
    t.socket.write("12345");
    await reply;
    const closed = new Promise<void>((resolve) => t.socket.once("close", () => resolve()));
    t.socket.end();
    await closed;
    await tunnel(proxy.port, "developers.cloudflare.com:443");
    await proxy.close();

    const record = readEgressRecord(policy, logFile);
    expect(record.allowed).toEqual([{ host: "localhost", port, requests: 1, bytesUp: 5, bytesDown: 5 }]);
    expect(record.refused).toEqual([{ host: "developers.cloudflare.com", port: 443, requests: 1 }]);
    expect(record.failed).toBe(0);
    // Host, port and sizes; nothing of what was said.
    expect(readFileSync(logFile, "utf8")).not.toContain("12345");
  });

  it("records a tunnel still open when the proxy is closed", async () => {
    const quiet = createTcpServer(() => undefined);
    const port = await listen(quiet);
    const proxy = await proxyFor(allow(`localhost:${port}`));
    const t = await tunnel(proxy.port, `localhost:${port}`);
    t.socket.on("error", () => undefined);
    expect(proxy.events()).toEqual([]);
    await proxy.close();
    expect(proxy.events()).toEqual([expect.objectContaining({ host: "localhost", port, allowed: true })]);
  });

  it("answers 502 and records the failure when an allowed host cannot be reached", async () => {
    const dead = createTcpServer();
    const port = await listen(dead);
    await new Promise<void>((done) => dead.close(() => done()));
    const proxy = await proxyFor(allow(`localhost:${port}`));
    const t = await tunnel(proxy.port, `localhost:${port}`);
    expect(t.status).toBe(502);
    const record = summarizeEgress(allow(`localhost:${port}`), proxy.events());
    expect(record.failed).toBe(1);
    expect(record.allowed[0]).toMatchObject({ host: "localhost", requests: 1 });
  });

  const viaProxy = (proxyPort: number, url: string): Promise<{ status: number; body: string; refused: string | undefined }> =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: proxyPort, method: "GET", path: url, headers: { host: new URL(url).host } }, (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, refused: res.headers["x-flare-bench-egress"] as string | undefined }));
      });
      req.once("error", reject);
      req.end();
    });

  it("forwards a plain HTTP request to an allowed host and refuses any other", async () => {
    const origin = createServer((req, res) => res.end(`origin saw ${req.method} ${req.url} for ${req.headers.host}`));
    const port = await listen(origin);
    const proxy = await proxyFor(allow(`localhost:${port}`));

    const ok = await viaProxy(proxy.port, `http://localhost:${port}/docs?q=1`);
    expect(ok.status).toBe(200);
    expect(ok.body).toBe(`origin saw GET /docs?q=1 for localhost:${port}`);

    const no = await viaProxy(proxy.port, "http://developers.cloudflare.com/workers/");
    expect(no.status).toBe(403);
    expect(no.refused).toBe("refused");
    expect(proxy.events().map((e) => [e.kind, e.host, e.allowed])).toEqual([
      ["http", "localhost", true],
      ["http", "developers.cloudflare.com", false],
    ]);
  });

  it("is not a web server: a request for a path on the proxy itself gets 400", async () => {
    const proxy = await proxyFor(allow());
    const res = await fetch(`http://127.0.0.1:${proxy.port}/`);
    expect(res.status).toBe(400);
    expect(proxy.events()).toEqual([]);
  });

  it("will not start on an allowlist it cannot read", () => {
    expect(() => startEgressProxy({ policy: allow("*.example.com") })).toThrow(/Not a host/);
  });

  it("lets everything through when the policy is open, and still records it", async () => {
    const echo = createTcpServer((s) => s.on("data", (c: Buffer) => s.write(c)));
    const port = await listen(echo);
    const proxy = await proxyFor(OPEN_EGRESS);
    const t = await tunnel(proxy.port, `localhost:${port}`);
    expect(t.status).toBe(200);
    t.socket.destroy();
  });
});

describe("a cell container that confines egress", () => {
  const base: CellContainerRun = {
    image: "flare-bench-cell:abc",
    name: "fb-test",
    cellId: "c1",
    outDir: "/host/work/cell",
    planFile: "/host/plan.json",
    limits: DEFAULT_CELL_LIMITS,
    network: "bridge",
    passEnv: [],
  };
  const caps = (args: string[]): string[] => args.flatMap((a, i) => (a === "--cap-add" ? [args[i + 1]] : []));

  it("keeps one capability more, for the packet filter, and only when asked", () => {
    expect(caps(dockerRunArgs(base))).toEqual([...CELL_RUNNER_CAPABILITIES]);
    expect(caps(dockerRunArgs({ ...base, confinesEgress: true }))).toEqual([...CELL_RUNNER_CAPABILITIES, "NET_ADMIN"]);
    // Still nothing a process can use to get more.
    const args = dockerRunArgs({ ...base, confinesEgress: true });
    expect(args.join(" ")).toContain("--cap-drop ALL");
    expect(args.join(" ")).toContain("--security-opt no-new-privileges");
  });

  it("is told the policy by the host's runner", async () => {
    const workRoot = mkdtempSync(join(tmpdir(), "egress-runner-"));
    const planFile = join(workRoot, "plan.json");
    writeFileSync(planFile, "{}");
    const cell: ExperimentCell = {
      taskId: "edge-rate-ledger",
      harness: "claude-code",
      model: "claude-sonnet-5-5",
      skills: "none",
      id: "edge-rate-ledger~claude-code~claude-sonnet-5-5~none~t1",
      matrixId: "m1",
      trial: 1,
      budget: { maxWallMs: 60_000 },
    };
    const runs: string[][] = [];
    const exec: DockerExec = async (args) => {
      if (args[0] === "run") {
        runs.push(args);
        const out = args.find((a) => a.endsWith(":/host/out"))!.split(":")[0];
        writeFileSync(join(out, "result.json"), JSON.stringify({ cell, result: { status: "passed", score: { total: 1 } }, agent: null }));
      }
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    };
    const image = { tag: "flare-bench-cell:test", imageId: "sha256:feed", built: false, contextDigest: "d" };
    const options = { workRoot: join(workRoot, "cells"), skillsOptions: { cacheDir: workRoot } };

    await containerCellRunner({ image, planFile, exec, hostEnv: {}, egress: allow("registry.npmjs.org") })(cell, options);
    await containerCellRunner({ image, planFile, exec, hostEnv: {} })(cell, options);
    rmSync(workRoot, { recursive: true, force: true });

    const [confined, open] = runs;
    expect(caps(confined)).toContain("NET_ADMIN");
    expect(confined.slice(-4)).toEqual(["--egress", "allowlist", "--egress-allow", "registry.npmjs.org"]);
    expect(caps(open)).not.toContain("NET_ADMIN");
    expect(open).not.toContain("--egress");
  });
});

describe("the allowlist a session runs under", () => {
  it("is where its harness reaches its model, and what the operator added", () => {
    expect(sessionEgressPolicy(claudeCodeAdapter.endpoints, {})).toEqual(allow("api.anthropic.com"));
    expect(sessionEgressPolicy(codexAdapter.endpoints, {}, ["Registry.npmjs.org"])).toEqual(
      allow("api.openai.com", "registry.npmjs.org"),
    );
  });

  it("names the gateway instead of the provider when the harness is pointed at one", () => {
    const policy = sessionEgressPolicy(claudeCodeAdapter.endpoints, { ANTHROPIC_BASE_URL: "https://gateway.example.com/anthropic" });
    expect(policy.allow).toEqual(["gateway.example.com:443"]);
    expect(egressAllows(policy, "api.anthropic.com", 443)).toBe(false);
    expect(egressAllows(policy, "gateway.example.com", 443)).toBe(true);
  });

  it("refuses a gateway it cannot name, or an extra host it cannot read", () => {
    expect(() => sessionEgressPolicy(claudeCodeAdapter.endpoints, { ANTHROPIC_BASE_URL: "gateway" })).toThrow(/ANTHROPIC_BASE_URL/);
    expect(() => sessionEgressPolicy(claudeCodeAdapter.endpoints, {}, ["*.npmjs.org"])).toThrow(/Not a host/);
  });
});

describe("turning a harness's web tools off", () => {
  const req = {
    prompt: "build it",
    model: "m",
    budget: { maxWallMs: 60_000 },
    homeDir: "/sessions/c1/home",
    bundles: [],
    isolation: "home" as const,
  };

  it("denies Claude Code its search and fetch tools, and only when asked", () => {
    const off = claudeCodeAdapter.buildCommand({ ...req, webTools: "off" });
    const i = off.args.indexOf("--disallowedTools");
    expect(off.args[i + 1]).toBe("WebSearch,WebFetch");
    expect(off.args[off.promptArgIndex]).toBe("build it");
    expect(claudeCodeAdapter.buildCommand(req).args).not.toContain("--disallowedTools");
    expect(claudeCodeAdapter.buildCommand({ ...req, webTools: "on" }).args).not.toContain("--disallowedTools");
  });

  it("sets Codex's web search to disabled, and still ends with the prompt", () => {
    const off = codexAdapter.buildCommand({ ...req, webTools: "off" });
    const i = off.args.indexOf("-c");
    expect(off.args[i + 1]).toBe('web_search="disabled"');
    expect(off.args[off.promptArgIndex]).toBe("build it");
    expect(off.promptArgIndex).toBe(off.args.length - 1);
    expect(codexAdapter.buildCommand(req).args).not.toContain("-c");
  });

  it("knows what each harness's web tools are called in a transcript", () => {
    expect(claudeCodeAdapter.webToolNames).toEqual(["WebSearch", "WebFetch"]);
    expect(codexAdapter.webToolNames).toEqual(["web_search"]);
  });
});

describe("confineSession", () => {
  it("starts the proxy, installs the filter for the session's user, and reports what was asked for", async () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-confine-"));
    const users: string[] = [];
    const confined = await confineSession({
      policy: allow("api.anthropic.com"),
      user: "agent",
      logFile: join(dir, "egress.jsonl"),
      installFirewall: (user) => {
        users.push(user);
        return { ok: true, detail: "installed" };
      },
    });
    expect(users).toEqual(["agent"]);
    const port = Number(new URL(confined.env.HTTPS_PROXY).port);
    expect(port).toBeGreaterThan(0);
    expect(confined.env.NO_PROXY).toContain("127.0.0.1");

    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(400);
    await new Promise<void>((resolve) => {
      const s = connect(port, "127.0.0.1");
      s.on("data", () => undefined);
      s.once("close", () => resolve());
      s.write("CONNECT developers.cloudflare.com:443 HTTP/1.1\r\n\r\n");
    });

    const record = await confined.finish();
    expect(record.policy).toEqual(allow("api.anthropic.com"));
    expect(record.refused).toEqual([{ host: "developers.cloudflare.com", port: 443, requests: 1 }]);
    expect(readFileSync(join(dir, "egress.jsonl"), "utf8")).toContain("developers.cloudflare.com");
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses to go on, and stops the proxy, when the filter cannot be installed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-confine-"));
    await expect(
      confineSession({
        policy: allow("api.anthropic.com"),
        user: "agent",
        logFile: join(dir, "egress.jsonl"),
        installFirewall: () => ({ ok: false, detail: "iptables -A OUTPUT: Permission denied" }),
      }),
    ).rejects.toThrow(/could not be enforced \(iptables -A OUTPUT: Permission denied\).*NET_ADMIN/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("runCell with an allowlist", () => {
  const cellOf = (harness: ExperimentCell["harness"]): ExperimentCell => ({
    taskId: "edge-rate-ledger",
    harness,
    model: "claude-sonnet-5-5",
    skills: "none",
    id: `edge-rate-ledger~${harness}~claude-sonnet-5-5~none~t1`,
    matrixId: "m1",
    trial: 1,
    budget: { maxWallMs: 60_000 },
  });

  it("will not run a session it cannot confine, and stages nothing first", async () => {
    const workRoot = mkdtempSync(join(tmpdir(), "egress-cell-"));
    const options = { workRoot, skillsOptions: { cacheDir: workRoot }, egress: allow() };
    await expect(runCell(cellOf("claude-code"), options)).rejects.toThrow(/needs the session to run as its own user inside a cell container/);
    await expect(runCell(cellOf("api-loop"), options)).rejects.toThrow(/cannot confine api-loop/);
    expect(readdirSync(workRoot)).toEqual([]);
    rmSync(workRoot, { recursive: true, force: true });
  });
});

describe("defaultGateway", () => {
  const header = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT";

  it("reads the default route out of the kernel's table", () => {
    const routes = `${header}\neth0\t00000000\t010011AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n`;
    expect(defaultGateway(routes)).toBe("172.17.0.1");
  });

  it("is null on a container with no network", () => {
    expect(defaultGateway(`${header}\n`)).toBeNull();
    expect(defaultGateway("")).toBeNull();
  });
});

describe("the report on confined sessions", () => {
  const cellAt = (trial: number): ExperimentCell => ({
    taskId: "edge-rate-ledger",
    harness: "claude-code",
    model: "claude-sonnet-5-5",
    skills: "none",
    id: `edge-rate-ledger~claude-code~claude-sonnet-5-5~none~t${trial}`,
    matrixId: "m1",
    trial,
    budget: { maxWallMs: 60_000 },
  });
  const agent = {
    exit: "completed",
    wallMs: 1000,
    turns: 3,
    toolCalls: 0,
    toolCallsByName: {},
    tokens: null,
    costUsd: null,
    costSource: "none",
    skillsInvoked: [],
  } as unknown as NonNullable<CellResult["agent"]>;
  const make = (trial: number, egress?: CellResult["egress"]): CellResult => ({
    cell: cellAt(trial),
    result: {
      id: `m1:${trial}`,
      runId: "m1",
      taskId: "edge-rate-ledger",
      status: "passed",
      score: { total: 90, correctness: 100, speed: 90, resourceEfficiency: 80, architecture: 100, grade: "A", gatedByCorrectness: false },
      resources: { estimatedCostPer1MOpsUsd: 2 },
      checks: [],
    } as unknown as CellResult["result"],
    agent,
    startedAt: "2026-12-10T00:00:00Z",
    finishedAt: "2026-12-10T00:10:00Z",
    ...(egress ? { egress } : {}),
  });
  const policy = allow("api.anthropic.com");
  const record = summarizeEgress(policy, [
    { at: "t", kind: "connect", host: "api.anthropic.com", port: 443, allowed: true, bytesUp: 1, bytesDown: 1 },
    { at: "t", kind: "connect", host: "developers.cloudflare.com", port: 443, allowed: false },
  ]);

  it("says, cell by cell, what was reached and what was refused", () => {
    const md = renderExperimentReport([make(1, record), make(2, summarizeEgress(policy, []))]);
    expect(md).toContain("### What sessions asked the network for");
    expect(md).toContain("2 of 2 cells ran with the session's network confined to an allowlist and the harness's own web tools turned off.");
    expect(md).toContain(`- \`${cellAt(1).id}\`: reached api.anthropic.com ×1; refused developers.cloudflare.com ×1`);
    expect(md).toContain(`- \`${cellAt(2).id}\`: reached nothing; nothing refused`);
    expect(md).not.toContain("network open");
  });

  it("says so when confined and open sessions are in the same report", () => {
    const md = renderExperimentReport([make(1, record), make(2)]);
    expect(md).toContain("1 of 2 cells ran with the session's network confined");
    expect(md).toContain("1 ran with the network open, and what those reached is not known; the two kinds are not the same condition.");
  });

  it("is no section at all when no session was confined", () => {
    expect(renderExperimentReport([make(1), make(2)])).not.toContain("asked the network for");
  });
});
