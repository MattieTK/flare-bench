import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyInvocation,
  EVAL_TASKS,
  isDeclaredRead,
  matchEndpoint,
  referenceProblems,
  renderContract,
  renderTaskPrompt,
  summarizeContractReads,
  validateContract,
  type ApiContract,
  type CliInvocation,
  type ContractRead,
  type EvalTaskResult,
} from "@flare-bench/core";
import { ContractObserver } from "../packages/eval-harness/src/contract-observer.ts";
import { BRIEF_RULES, buildTaskBrief } from "../packages/eval-harness/src/harnesses/brief.ts";

const contract: ApiContract = {
  messages: [
    { endpoint: "POST /v1/tenants", status: 200 },
    {
      endpoint: "POST /v1/consume",
      when: "charged",
      status: 200,
      fields: { allowed: "true", balance: "quota units left" },
    },
    { endpoint: "POST /v1/consume", when: "refused", status: 429, fields: { retryAfterMs: "milliseconds to wait" } },
    {
      endpoint: "GET /v1/tenants/:tenantId/balance",
      status: 200,
      fields: { usedUnits: "units charged", "events[].seq": "sequence number", meta: "free-form object" },
    },
    { endpoint: "GET /cdn/:originId/*", status: 200, body: "the origin's body", headers: { "X-Cache-Status": "HIT or MISS" } },
    { endpoint: "WS /v1/docs/:docId/ws", when: "after each op", fields: { type: '"ack"', opId: "the op's id" } },
  ],
  rules: ["A refused request charges nothing."],
};

function read(endpoint: string, path: string, kind: ContractRead["kind"] = "field", present = 1, absent = 0): ContractRead {
  return { endpoint, kind, path, present, absent };
}

describe("matchEndpoint", () => {
  it("matches by method and path, with parameters and wildcards", () => {
    expect(matchEndpoint(contract, "POST", "/v1/consume")).toBe("POST /v1/consume");
    expect(matchEndpoint(contract, "post", "/v1/consume/")).toBe("POST /v1/consume");
    expect(matchEndpoint(contract, "GET", "/v1/tenants/acme/balance")).toBe("GET /v1/tenants/:tenantId/balance");
    expect(matchEndpoint(contract, "GET", "/cdn/o1/a/b/c.bin")).toBe("GET /cdn/:originId/*");
  });

  it("returns null for an undeclared method or path", () => {
    expect(matchEndpoint(contract, "GET", "/v1/consume")).toBeNull();
    expect(matchEndpoint(contract, "GET", "/v1/tenants/acme")).toBeNull();
    expect(matchEndpoint(undefined, "GET", "/")).toBeNull();
  });

  it("prefers the more specific of two matching endpoints", () => {
    const c: ApiContract = {
      messages: [
        { endpoint: "GET /v1/items/:id", status: 200 },
        { endpoint: "GET /v1/items/latest", status: 200 },
        { endpoint: "GET /v1/*", status: 200 },
      ],
    };
    expect(matchEndpoint(c, "GET", "/v1/items/latest")).toBe("GET /v1/items/latest");
    expect(matchEndpoint(c, "GET", "/v1/items/7")).toBe("GET /v1/items/:id");
    expect(matchEndpoint(c, "GET", "/v1/other/thing")).toBe("GET /v1/*");
  });
});

describe("isDeclaredRead", () => {
  it("covers declared fields across every message of an endpoint", () => {
    expect(isDeclaredRead(contract, read("POST /v1/consume", "balance"))).toBe(true);
    expect(isDeclaredRead(contract, read("POST /v1/consume", "retryAfterMs"))).toBe(true);
    expect(isDeclaredRead(contract, read("POST /v1/consume", "remaining"))).toBe(false);
  });

  it("covers the parent of a declared field and anything inside a declared object", () => {
    const e = "GET /v1/tenants/:tenantId/balance";
    expect(isDeclaredRead(contract, read(e, "events"))).toBe(true);
    expect(isDeclaredRead(contract, read(e, "events[].seq"))).toBe(true);
    expect(isDeclaredRead(contract, read(e, "events[].units"))).toBe(false);
    expect(isDeclaredRead(contract, read(e, "meta.anything.deep"))).toBe(true);
    // A name that merely starts with a declared one is a different field.
    expect(isDeclaredRead(contract, read(e, "usedUnitsTotal"))).toBe(false);
  });

  it("treats a declared body as covering every field, and headers case-insensitively", () => {
    const e = "GET /cdn/:originId/*";
    expect(isDeclaredRead(contract, read(e, "version"))).toBe(true);
    expect(isDeclaredRead(contract, read(e, "x-cache-status", "header"))).toBe(true);
    expect(isDeclaredRead(contract, read(e, "x-origin-hits", "header"))).toBe(false);
  });

  it("declares nothing without a contract or for an unknown endpoint", () => {
    expect(isDeclaredRead(undefined, read("POST /v1/consume", "allowed"))).toBe(false);
    expect(isDeclaredRead(contract, read("GET /v1/secret", "x"))).toBe(false);
  });
});

describe("summarizeContractReads", () => {
  it("separates undeclared reads from declared fields that never came back", () => {
    const e = "GET /v1/tenants/:tenantId/balance";
    const summary = summarizeContractReads(contract, [
      read(e, "usedUnits", "field", 0, 3),
      read(e, "settledUnits", "field", 0, 3),
      read("POST /v1/consume", "allowed", "field", 80, 0),
      read("POST /v1/consume", "balance", "field", 1, 1),
    ]);
    expect(summary.undeclared).toEqual([`${e} settledUnits`]);
    expect(summary.neverReturned).toEqual([`${e} usedUnits`]);
  });

  it("reports an absent parent once, not each of its children", () => {
    const e = "GET /v1/tenants/:tenantId/balance";
    const summary = summarizeContractReads(contract, [
      read(e, "events", "field", 0, 1),
      read(e, "events[].seq", "field", 0, 1),
    ]);
    expect(summary.neverReturned).toEqual([`${e} events`]);
  });

  it("labels headers", () => {
    const summary = summarizeContractReads(contract, [read("GET /cdn/:originId/*", "x-cache-status", "header", 0, 2)]);
    expect(summary.neverReturned).toEqual(["GET /cdn/:originId/* header x-cache-status"]);
  });
});

describe("rendering", () => {
  it("renders every message, field, header, body and rule", () => {
    const text = renderContract(contract);
    expect(text).toContain("POST /v1/consume -> 200, charged");
    expect(text).toContain("  - balance: quota units left");
    expect(text).toContain("POST /v1/consume -> 429, refused");
    expect(text).toContain("  - header X-Cache-Status: HIT or MISS");
    expect(text).toContain("  - body: the origin's body");
    expect(text).toContain("WS /v1/docs/:docId/ws -> after each op");
    expect(text).toContain("Also graded:\n- A refused request charges nothing.");
  });

  it("appends the contract to the prompt, and leaves a prompt without one alone", () => {
    expect(renderTaskPrompt({ prompt: "  Build it.\n" })).toBe("Build it.");
    const full = renderTaskPrompt({ prompt: "Build it.", contract });
    expect(full.startsWith("Build it.\n\nResponse contract\n")).toBe(true);
  });
});

describe("validateContract", () => {
  it("accepts a well-formed contract", () => {
    expect(validateContract(contract)).toEqual([]);
  });

  it("flags unknown methods, bad paths, duplicates, empty messages and missing meanings", () => {
    const problems = validateContract({
      messages: [
        { endpoint: "FETCH /x", status: 200 },
        { endpoint: "GET x", status: 200 },
        { endpoint: "GET /dup", status: 200 },
        { endpoint: "GET /dup", status: 200 },
        { endpoint: "GET /empty" },
        { endpoint: "GET /vague", fields: { a: "" } },
      ],
    });
    expect(problems).toEqual([
      "FETCH /x: unknown method",
      "GET x: path must start with /",
      "GET /dup: declared twice with the same status and condition",
      "GET /empty: declares nothing",
      "GET /vague a: no meaning given",
    ]);
  });
});

describe("referenceProblems", () => {
  const base = { taskId: "t", status: "passed" } as EvalTaskResult;

  it("is empty for a passing reference whose grader reads only declared fields", () => {
    expect(referenceProblems([{ ...base, contract: { reads: [], undeclared: [], neverReturned: [] } }])).toEqual([]);
  });

  it("names each defect", () => {
    const problems = referenceProblems([
      { ...base, status: "partial", contract: { reads: [], undeclared: ["GET /a x"], neverReturned: ["GET /a y"] } },
      { ...base, taskId: "u" },
    ]);
    expect(problems).toEqual([
      "t: the reference did not pass (partial)",
      "t: the grader reads GET /a x, which the contract does not declare",
      "t: the reference never returns GET /a y, which the contract declares",
      "u: no contract observation was recorded",
    ]);
  });
});

describe("ContractObserver", () => {
  let server: Server;
  let baseUrl = "";

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/v1/consume") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ allowed: true, balance: 93, nested: { deep: { value: 1 } }, nothing: null }));
      } else if (url.pathname.endsWith("/balance")) {
        res.writeHead(200, { "content-type": "application/json", "x-cache-status": "HIT" });
        res.end(JSON.stringify({ usedUnits: 7, events: [{ seq: 1 }, { seq: 2 }] }));
      } else if (url.pathname.startsWith("/cdn-cgi/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ spans: [1] }));
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });

  afterAll(() => {
    server.close();
  });

  async function observed<T>(c: ApiContract | undefined, run: (observer: ContractObserver) => Promise<T>) {
    const observer = new ContractObserver(baseUrl, c);
    const stop = observer.install();
    try {
      await run(observer);
    } finally {
      stop();
    }
    return observer.result();
  }

  it("records field reads by contract endpoint without changing what the grader sees", async () => {
    const result = await observed(contract, async () => {
      const res = await fetch(`${baseUrl}/v1/consume`, { method: "POST", body: "{}" });
      const data = (await res.json()) as Record<string, unknown>;
      expect(data.allowed).toBe(true);
      expect(Number(data.balance)).toBe(93);
      expect(data.missing).toBeUndefined();
      expect((data.nested as { deep: { value: number } }).deep.value).toBe(1);
      expect(data.nothing).toBeNull();
    });
    const paths = Object.fromEntries(result.reads.map((r) => [r.path, [r.present, r.absent]]));
    expect(paths).toEqual({
      allowed: [1, 0],
      balance: [1, 0],
      missing: [0, 1],
      nested: [1, 0],
      "nested.deep": [1, 0],
      "nested.deep.value": [1, 0],
      nothing: [0, 1],
    });
    expect(result.reads.every((r) => r.endpoint === "POST /v1/consume")).toBe(true);
    expect(result.undeclared).toEqual([
      "POST /v1/consume missing",
      "POST /v1/consume nested",
      "POST /v1/consume nested.deep",
      "POST /v1/consume nested.deep.value",
      "POST /v1/consume nothing",
    ]);
  });

  it("does not count serializing a body as reading it", async () => {
    const result = await observed(contract, async () => {
      const res = await fetch(`${baseUrl}/v1/consume`, { method: "POST" });
      const data = await res.json();
      expect(JSON.stringify(data)).toBe('{"allowed":true,"balance":93,"nested":{"deep":{"value":1}},"nothing":null}');
      expect(JSON.stringify({ wrapped: data })).toContain('"wrapped":{"allowed":true');
    });
    expect(result.reads).toEqual([]);
  });

  it("records array element reads under [] and header reads by name", async () => {
    const result = await observed(contract, async () => {
      const res = await fetch(`${baseUrl}/v1/tenants/acme/balance`);
      expect(res.headers.get("X-Cache-Status")).toBe("HIT");
      expect(res.headers.get("warning")).toBeNull();
      const data = (await res.json()) as { usedUnits: number; events: Array<{ seq: number }> };
      expect(Array.isArray(data.events)).toBe(true);
      expect(data.events.length).toBe(2);
      expect(data.events.map((e) => e.seq)).toEqual([1, 2]);
      expect(data.events.every((e) => e.seq > 0)).toBe(true);
    });
    const e = "GET /v1/tenants/:tenantId/balance";
    expect(result.reads).toEqual([
      { endpoint: e, kind: "field", path: "events", present: 4, absent: 0 },
      { endpoint: e, kind: "field", path: "events[].seq", present: 4, absent: 0 },
      { endpoint: e, kind: "header", path: "warning", present: 0, absent: 1 },
      { endpoint: e, kind: "header", path: "x-cache-status", present: 1, absent: 0 },
    ]);
    expect(result.undeclared).toEqual([`${e} header warning`, `${e} header x-cache-status`]);
  });

  it("uses the literal path for an endpoint the contract does not know", async () => {
    const result = await observed(contract, async () => {
      const res = await fetch(`${baseUrl}/v1/unknown`);
      const data = (await res.json()) as { error?: string };
      expect(data.error).toBe("not found");
    });
    expect(result.undeclared).toEqual(["GET /v1/unknown error"]);
  });

  it("ignores the runtime's own endpoints and other origins, and restores fetch", async () => {
    const before = globalThis.fetch;
    const result = await observed(contract, async () => {
      const res = await fetch(`${baseUrl}/cdn-cgi/explorer/api/spans`);
      const data = (await res.json()) as { spans: number[] };
      expect(data.spans).toEqual([1]);
    });
    expect(result.reads).toEqual([]);
    expect(globalThis.fetch).toBe(before);
  });

  it("observes values the grader parsed itself", async () => {
    const observer = new ContractObserver(baseUrl, contract);
    const message = observer.observe("WS /v1/docs/:docId/ws", JSON.parse('{"type":"ack","opId":"a","extra":1}') as Record<string, unknown>);
    expect(message.type === "ack" && typeof message.opId === "string").toBe(true);
    expect(observer.observe("WS /v1/docs/:docId/ws", "text")).toBe("text");
    const result = observer.result();
    expect(result.reads.map((r) => r.path)).toEqual(["opId", "type"]);
    expect(result.undeclared).toEqual([]);
  });

  it("flags every read when the task has no contract", async () => {
    const result = await observed(undefined, async () => {
      const res = await fetch(`${baseUrl}/v1/consume`, { method: "POST" });
      const data = (await res.json()) as { allowed?: boolean };
      expect(data.allowed).toBe(true);
    });
    expect(result.undeclared).toEqual(["POST /v1/consume allowed"]);
  });
});

describe("task contracts", () => {
  it("every task has a well-formed contract", () => {
    for (const task of EVAL_TASKS) {
      expect(task.contract, task.id).toBeDefined();
      expect(validateContract(task.contract!), task.id).toEqual([]);
    }
  });

  it("the brief carries the contract and the ground rules", () => {
    for (const task of EVAL_TASKS) {
      const brief = buildTaskBrief(task);
      expect(brief).toContain("Response contract");
      for (const message of task.contract!.messages) {
        expect(brief, `${task.id} ${message.endpoint}`).toContain(message.endpoint);
        for (const field of Object.keys(message.fields ?? {})) expect(brief).toContain(`  - ${field}: `);
      }
      expect(brief.endsWith(`${BRIEF_RULES}\n`)).toBe(true);
    }
  });

  it("defines the fields the first pilot showed were ambiguous", () => {
    const ledger = EVAL_TASKS.find((t) => t.id === "edge-rate-ledger")!;
    const text = renderTaskPrompt(ledger);
    expect(text).toMatch(/balance: quota units the tenant has left/);
    expect(text).toMatch(/usedUnits: every unit charged/);
    expect(text).toMatch(/settledUnits: the part of usedUnits already written/);
  });

  it("tells sessions how to share a machine", () => {
    expect(BRIEF_RULES).toContain("stop only the processes you started, by process id");
    expect(BRIEF_RULES).toContain("Never stop processes by name or pattern");
  });
});

describe("signal exits", () => {
  function inv(exitCode: number | null): CliInvocation {
    return {
      id: "1",
      tool: "cf",
      argv: ["dev"],
      cwd: "/p",
      startedAt: "2026-12-09T00:00:00.000Z",
      durationMs: 1000,
      exitCode,
      stdoutTail: "",
      stderrTail: "",
      nested: false,
      script: null,
    } as CliInvocation;
  }

  it("treats a process ended by a signal as terminated, not failed", () => {
    for (const code of [129, 130, 137, 143]) {
      const c = classifyInvocation(inv(code));
      expect(c.outcome, String(code)).toBe("terminated");
      expect(c.failureClass).toBeNull();
    }
    expect(classifyInvocation(inv(1)).outcome).toBe("failed");
    expect(classifyInvocation(inv(0)).outcome).toBe("ok");
  });
});
