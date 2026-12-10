import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { descendantsOf, parseProcessTable, readProcessTable, signalTree, strays } from "../packages/eval-harness/src/process-tree.ts";
import { whyServerStopped } from "../packages/eval-harness/src/runner.ts";

const TABLE = `
    1     0     1
  100     1   100
  101   100   100
  102   101   102
  103   102   102
  200     1   200
  201   200   200
not a row
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (done: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return done();
};

describe("what a signal to a server has to reach", () => {
  it("reads the process table and leaves out what is not a row", () => {
    const table = parseProcessTable(TABLE);
    expect(table).toHaveLength(7);
    expect(table[3]).toEqual({ pid: 102, ppid: 101, pgid: 102 });
  });

  it("finds everything a process started, however far down, and nothing beside it", () => {
    const table = parseProcessTable(TABLE);
    expect(descendantsOf(100, table).map((r) => r.pid)).toEqual([101, 102, 103]);
    expect(descendantsOf(200, table).map((r) => r.pid)).toEqual([201]);
    expect(descendantsOf(103, table)).toEqual([]);
  });

  it("names only the processes a signal to the group would miss", () => {
    const table = parseProcessTable(TABLE);
    // 101 is in the server's group; 102 started a group of its own and 103 is in that.
    expect(strays(100, table)).toEqual([102, 103]);
    expect(strays(200, table)).toEqual([]);
  });

  it("ends a server whose child left its group, which a signal to the group does not", async () => {
    // The shape of `cf dev`: a process that hands over to another in a group of that one's own.
    const script = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      console.log(child.pid);
      setInterval(() => {}, 1000);
    `;
    const start = () =>
      new Promise<{ server: number; child: number }>((resolve, reject) => {
        const server = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
        server.once("error", reject);
        server.stdout!.once("data", (chunk: Buffer) => resolve({ server: server.pid!, child: Number(chunk.toString().trim()) }));
      });

    // A signal to the group alone: the server goes and its child serves on.
    const first = await start();
    expect(strays(first.server, readProcessTable())).toEqual([first.child]);
    process.kill(-first.server, "SIGKILL");
    expect(await until(() => !alive(first.server))).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(alive(first.child)).toBe(true);
    process.kill(first.child, "SIGKILL");

    // The same signal sent to the tree.
    const second = await start();
    signalTree(second.server, "SIGKILL");
    expect(await until(() => !alive(second.server) && !alive(second.child))).toBe(true);
  });

  it("does not throw at a process that has already gone", () => {
    expect(() => signalTree(2 ** 22 + 12345, "SIGKILL", [2 ** 22 + 12346])).not.toThrow();
  });
});

describe("why a server stopped by itself", () => {
  // What `vite preview` printed for a build from pilot 11 whose entry also exports a string.
  const refused = [
    "➜  Local:   http://127.0.0.1:59950/",
    "The Local Explorer API is available at http://127.0.0.1:59950/cdn-cgi/local/explorer/api",
    "service core:user:points-ledger: Uncaught TypeError: Incorrect type for map entry 'LEDGER': the provided value is not of type 'function or ExportedHandler'.",
    'A DurableObjectNamespace in the config referenced the class "Ledger", but no such Durable Object class is exported from the worker.',
    "/work/node_modules/miniflare/dist/src/index.js:42640",
    "throw new MiniflareCoreError(",
    "MiniflareCoreError [ERR_RUNTIME_FAILURE]: The Workers runtime failed to start. There was likely a problem with the workerd binary or your configuration.",
    ...Array.from({ length: 40 }, (_, i) => `    at frame${i} (/a/very/long/path/to/node_modules/miniflare/dist/src/index.js:${i}:1)`),
    "Node.js v26.15.0",
  ].join("\n");

  it("gives the runtime's own reason, which is not at the end of what was printed", () => {
    expect(refused.slice(-1500)).not.toContain("LEDGER");
    expect(whyServerStopped(refused)).toBe(
      "the runtime refused it: Uncaught TypeError: Incorrect type for map entry 'LEDGER': the provided value is not of type 'function or ExportedHandler'.",
    );
  });

  it("gives the end of the output when the runtime said nothing", () => {
    const other = `${"x".repeat(3000)}\nError: listen EADDRINUSE: address already in use 127.0.0.1:8787`;
    expect(whyServerStopped(other)).toHaveLength(1500);
    expect(whyServerStopped(other)).toContain("EADDRINUSE");
  });
});
