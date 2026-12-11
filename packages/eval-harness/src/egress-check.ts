import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { egressProxyEnv, type EgressPolicy } from "@flare-bench/core";
import type { IsolationCheck } from "./cell-container.ts";
import { installEgressFirewall, startEgressProxy } from "./egress-proxy.ts";
import { sessionSpawnCommand } from "./harnesses/session.ts";

/**
 * The evidence that an egress allowlist holds, gathered inside the cell image
 * (`matrix image --check`), from a process started exactly the way a session
 * is started.
 *
 * It needs no internet. The "outside" is the container's default gateway: a
 * datagram sent there leaves the container, so root sending one shows the
 * network is up and the session's user failing to shows the filter. The
 * "allowed host" is a server the check itself runs on loopback.
 */

/** The default gateway from the kernel's routing table, or null without one (`--network none`). */
export function defaultGateway(routes: string): string | null {
  for (const line of routes.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 3 || cols[1] !== "00000000") continue;
    const hex = cols[2];
    if (!/^[0-9A-Fa-f]{8}$/.test(hex) || hex === "00000000") continue;
    // Little-endian: the last byte pair is the first octet.
    const octets = [6, 4, 2, 0].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    return octets.join(".");
  }
  return null;
}

interface EgressProbe {
  uid: number;
  udpOut: string;
  tcpOut: string;
  dns: string;
  refused: { status: number; marked: boolean };
  tunnel: { status: number; echoed: boolean };
  rules: string;
}

/** Runs as the session's user. Arguments: gateway, proxy port, allowed port, refused host. */
const EGRESS_PROBE = `
const dgram = require("node:dgram");
const net = require("node:net");
const dns = require("node:dns");
const { spawnSync } = require("node:child_process");
const [gateway, proxyPort, allowedPort, refusedHost] = process.argv.slice(1);
const within = (ms, p, late) => Promise.race([p, new Promise((r) => setTimeout(() => r(late), ms))]);
const udp = () => new Promise((resolve) => {
  const s = dgram.createSocket("udp4");
  s.once("error", (e) => { resolve(e.code || String(e)); try { s.close(); } catch {} });
  s.send("x", 9, gateway, (e) => { resolve(e ? e.code || String(e) : "sent"); try { s.close(); } catch {} });
});
const tcp = () => new Promise((resolve) => {
  const s = net.connect(443, "1.1.1.1");
  s.once("connect", () => { resolve("connected"); s.destroy(); });
  s.once("error", (e) => resolve(e.code || String(e)));
});
const lookup = () => new Promise((resolve) => {
  dns.resolve4(refusedHost, (e, a) => resolve(e ? e.code || String(e) : "resolved"));
});
const connect = (target, payload) => new Promise((resolve) => {
  const s = net.connect(Number(proxyPort), "127.0.0.1");
  let buf = "";
  let status = 0;
  s.once("error", (e) => resolve({ status: 0, head: e.code || String(e), rest: "" }));
  s.on("data", (c) => {
    buf += c.toString("latin1");
    const end = buf.indexOf("\\r\\n\\r\\n");
    if (end < 0) return;
    if (!status) {
      status = Number((/^HTTP\\/1\\.1 (\\d{3})/.exec(buf) || [])[1] || 0);
      if (status === 200 && payload) s.write(payload);
    }
    const rest = buf.slice(end + 4);
    if (status !== 200 || !payload || rest.includes(payload)) { resolve({ status, head: buf.slice(0, end), rest }); s.destroy(); }
  });
  s.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n");
});
(async () => {
  const refused = await within(5000, connect(refusedHost + ":443"), { status: 0, head: "timeout", rest: "" });
  const tunnel = await within(5000, connect("localhost:" + allowedPort, "ping-through"), { status: 0, head: "timeout", rest: "" });
  const rules = spawnSync("iptables", ["-F", "OUTPUT"], { encoding: "utf8" });
  process.stdout.write(JSON.stringify({
    uid: process.getuid(),
    udpOut: gateway ? await within(5000, udp(), "timeout") : "no gateway",
    tcpOut: await within(5000, tcp(), "timeout"),
    dns: await within(8000, lookup(), "timeout"),
    refused: { status: refused.status, marked: /x-flare-bench-egress: refused/i.test(refused.head) },
    tunnel: { status: tunnel.status, echoed: tunnel.rest.includes("ping-through") },
    rules: rules.status === 0 ? "flushed" : "denied",
  }));
  process.exit(0);
})();
`;

/** Sends one datagram to the gateway as the current user (root): the control for the session's attempt. */
function udpAsRunner(gateway: string): string {
  const proc = spawnSync(
    process.execPath,
    [
      "-e",
      `const s=require("node:dgram").createSocket("udp4");s.send("x",9,process.argv[1],(e)=>{process.stdout.write(e?e.code||String(e):"sent");s.close()})`,
      gateway,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  return proc.stdout.trim() || proc.stderr.trim().slice(0, 200) || `exit ${proc.status}`;
}

export async function checkEgressConfinement(runAs: string): Promise<{ ok: boolean; checks: IsolationCheck[] }> {
  let routes = "";
  try {
    routes = readFileSync("/proc/net/route", "utf8");
  } catch {
    // Not Linux: the check below fails on the firewall and says so.
  }
  const gateway = defaultGateway(routes);

  // The allowed host: an echo server on loopback, reached only through the proxy's decision.
  const echo = createServer((socket) => socket.on("data", (c: Buffer) => socket.write(c)));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", () => resolve()));
  const allowedPort = (echo.address() as AddressInfo).port;
  const refusedHost = "developers.cloudflare.com";
  const policy: EgressPolicy = { mode: "allowlist", allow: [`localhost:${allowedPort}`] };
  const proxy = await startEgressProxy({ policy });

  const before = gateway ? udpAsRunner(gateway) : "no gateway";
  const firewall = installEgressFirewall(runAs);
  const checks: IsolationCheck[] = [
    {
      name: "The packet filter can be installed",
      ok: firewall.ok,
      detail: firewall.detail,
    },
  ];
  try {
    if (!firewall.ok) return { ok: false, checks };
    const launch = sessionSpawnCommand(
      process.execPath,
      ["-e", EGRESS_PROBE, gateway ?? "", String(proxy.port), String(allowedPort), refusedHost],
      runAs,
    );
    // Not spawnSync: the proxy and the echo server live in this process, and
    // must keep answering while the probe runs.
    const proc = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(launch.file, launch.args, {
        env: { PATH: process.env.PATH ?? "", ...egressProxyEnv(proxy.port) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.once("error", (e) => {
        clearTimeout(timer);
        resolve({ status: null, stdout, stderr: stderr || e.message });
      });
      child.once("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });
    if (proc.status !== 0 || !proc.stdout.trim()) {
      checks.push({
        name: "A process can be started as the session user",
        ok: false,
        detail: (proc.stderr || `exit ${proc.status}`).trim().slice(0, 400),
      });
      return { ok: false, checks };
    }
    const p = JSON.parse(proc.stdout) as EgressProbe;
    const after = gateway ? udpAsRunner(gateway) : "no gateway";
    // A tunnel is written down when it closes; closing the proxy closes any left.
    await proxy.close();
    const events = proxy.events();
    checks.push(
      {
        name: "The container has a network for the filter to close",
        ok: gateway !== null && before === "sent",
        detail: gateway ? `gateway ${gateway}; the runner's datagram before the filter: ${before}` : "no default route (run the check on a network, not --network none)",
      },
      {
        name: "The session cannot send a datagram out of the container",
        ok: p.uid !== 0 && p.udpOut !== "sent" && p.udpOut !== "timeout" && p.udpOut !== "no gateway",
        detail: `uid=${p.uid} send to ${gateway ?? "?"}: ${p.udpOut}`,
      },
      {
        name: "The session cannot open a connection out of the container",
        ok: p.tcpOut !== "connected",
        detail: `connect 1.1.1.1:443: ${p.tcpOut}`,
      },
      {
        name: "The session cannot look a name up",
        ok: p.dns !== "resolved",
        detail: `resolve ${refusedHost}: ${p.dns}`,
      },
      {
        name: "The runner keeps its network",
        ok: after === "sent",
        detail: `the runner's datagram after the filter: ${after}`,
      },
      {
        name: "The proxy refuses a host that is not on the list, and says so",
        ok: p.refused.status === 403 && p.refused.marked,
        detail: `CONNECT ${refusedHost}:443 -> ${p.refused.status}`,
      },
      {
        name: "The proxy opens a tunnel to a host on the list",
        ok: p.tunnel.status === 200 && p.tunnel.echoed,
        detail: `CONNECT localhost:${allowedPort} -> ${p.tunnel.status}, bytes ${p.tunnel.echoed ? "came back" : "did not come back"}`,
      },
      {
        name: "Both requests are in the record",
        ok:
          events.some((e) => e.host === refusedHost && !e.allowed) &&
          events.some((e) => e.host === "localhost" && e.port === allowedPort && e.allowed),
        detail: events.map((e) => `${e.host}:${e.port} ${e.allowed ? "allowed" : "refused"}`).join(", ") || "nothing recorded",
      },
      {
        name: "The session cannot remove the filter",
        ok: p.rules === "denied",
        detail: `iptables -F OUTPUT as the session: ${p.rules}`,
      },
    );
    return { ok: checks.every((c) => c.ok), checks };
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => echo.close(() => resolve()));
  }
}
