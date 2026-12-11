import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  declaredDurableObjectClasses,
  durableObjectClassChanges,
  EVAL_TASKS,
  evaluateConfigAssertions,
  getPath,
  matchValue,
  parseBuildOutput,
  resourceIdentity,
  summarizeBuiltConfig,
  type BuiltConfig,
  type ConfigAssertion,
} from "@flare-bench/core";
import { checkTaskConfig, readBuiltConfig, type ContextBuild } from "../packages/eval-harness/src/config-eval.ts";

// Shapes copied from what `cf build` 1.0.0-rc.9 writes for a ledger-style project.
function rootConfig(mode = "production", isPreview = false) {
  return { producer: { name: "@cloudflare/vite-plugin", version: "2.0.0-rc.10" }, buildContext: { isPreview, mode } };
}

function ledgerWorker(overrides: {
  name?: string;
  d1?: string;
  r2?: string;
  queue?: string;
  doWorker?: string | null;
  storage?: string;
  drop?: string[];
} = {}) {
  const name = overrides.name ?? "ledger";
  const env: Record<string, unknown> = {
    RATE_DO: {
      type: "durable-object",
      className: "TenantMeterDO",
      ...(overrides.doWorker === null ? {} : { worker: overrides.doWorker ?? name }),
    },
    LEDGER_DB: { type: "d1", id: overrides.d1 ?? "11111111-1111-1111-1111-111111111111" },
    TIER_KV: { type: "kv" },
    AUDIT_R2: { type: "r2", name: overrides.r2 ?? "audit-r2" },
    USAGE_QUEUE: { type: "queue", name: overrides.queue ?? "usage-queue" },
    API_KEY: { type: "secret" },
  };
  for (const key of overrides.drop ?? []) delete env[key];
  return {
    name,
    compatibilityDate: "2026-09-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    triggers: [{ type: "queue", name: overrides.queue ?? "usage-queue", maxBatchSize: 50 }],
    env,
    exports: {
      TenantMeterDO: { type: "durable-object", storage: overrides.storage ?? "sqlite" },
      default: { type: "worker" },
    },
  };
}

function built(mode: string, isPreview: boolean, ...workers: Array<{ dir: string; config: unknown }>): BuiltConfig {
  return parseBuildOutput({ rootConfig: rootConfig(mode, isPreview), workers });
}

const production = built("production", false, { dir: "default", config: ledgerWorker() });

function run(assertion: ConfigAssertion, contexts: Record<string, BuiltConfig | undefined> = { production }) {
  const [check] = evaluateConfigAssertions(contexts, [assertion]);
  return check;
}

describe("parseBuildOutput", () => {
  it("normalizes bindings, exports and triggers", () => {
    expect(production.mode).toBe("production");
    expect(production.isPreview).toBe(false);
    expect(production.producer).toBe("@cloudflare/vite-plugin@2.0.0-rc.10");
    const [w] = production.workers;
    expect(w.name).toBe("ledger");
    expect(w.bindings.map((b) => `${b.name}:${b.type}`)).toEqual([
      "RATE_DO:durable-object",
      "LEDGER_DB:d1",
      "TIER_KV:kv",
      "AUDIT_R2:r2",
      "USAGE_QUEUE:queue",
      "API_KEY:secret",
    ]);
    expect(w.bindings[0].props).toEqual({ className: "TenantMeterDO", worker: "ledger" });
    expect(w.exports).toContainEqual({ name: "TenantMeterDO", type: "durable-object", props: { storage: "sqlite" } });
    expect(w.triggers).toEqual([{ type: "queue", props: { name: "usage-queue", maxBatchSize: 50 } }]);
  });

  it("puts the entry Worker first and orders auxiliaries by name", () => {
    const c = built(
      "production",
      false,
      { dir: "zeta", config: { name: "zeta" } },
      { dir: "default", config: { name: "main" } },
      { dir: "alpha", config: { name: "alpha" } },
    );
    expect(c.workers.map((w) => w.name)).toEqual(["main", "alpha", "zeta"]);
  });

  it("survives malformed input without throwing", () => {
    const c = parseBuildOutput({
      rootConfig: null,
      workers: [{ dir: "default", config: { env: [], triggers: "nope", exports: { X: 3 } } }],
    });
    expect(c.mode).toBe("production");
    expect(c.producer).toBeNull();
    expect(c.workers[0]).toMatchObject({ name: "default", bindings: [], triggers: [] });
    expect(c.workers[0].exports).toEqual([{ name: "X", type: "unknown", props: {} }]);
  });

  it("reads the build context", () => {
    const c = built("staging", true, { dir: "default", config: ledgerWorker() });
    expect(c.mode).toBe("staging");
    expect(c.isPreview).toBe(true);
  });
});

describe("matchValue and getPath", () => {
  it("compares bare values deeply", () => {
    expect(matchValue("a", "a")).toBe(true);
    expect(matchValue(1, 1)).toBe(true);
    expect(matchValue("1", 1)).toBe(false);
    expect(matchValue(undefined, null)).toBe(true);
  });

  it("supports every matcher", () => {
    expect(matchValue("x", { exists: true })).toBe(true);
    expect(matchValue(undefined, { exists: true })).toBe(false);
    expect(matchValue(null, { exists: false })).toBe(true);
    expect(matchValue("preview-db", { matches: "^preview-" })).toBe(true);
    expect(matchValue(undefined, { matches: ".*" })).toBe(false);
    expect(matchValue("b", { oneOf: ["a", "b"] })).toBe(true);
    expect(matchValue(5, { atLeast: 5 })).toBe(true);
    expect(matchValue(5, { atMost: 4 })).toBe(false);
    expect(matchValue("5", { atLeast: 1 })).toBe(false);
    expect(matchValue("sqlite", { not: "sqlite" })).toBe(false);
    expect(matchValue("kv", { not: { oneOf: ["sqlite"] } })).toBe(true);
  });

  it("reads dotted paths and array indexes", () => {
    const v = { a: { b: [{ c: 7 }] } };
    expect(getPath(v, "a.b.0.c")).toBe(7);
    expect(getPath(v, "a.x.y")).toBeUndefined();
  });
});

describe("count assertions", () => {
  it("defaults to at least one match", () => {
    const check = run({ id: "q", description: "consumes a queue", kind: "count", of: "triggers", type: "queue" });
    expect(check).toMatchObject({ id: "config-q", category: "architecture", passed: true, weight: 1 });
    expect(check.detail).toContain("[production] 1 triggers of type queue");
  });

  it("fails when nothing matches and says what was expected", () => {
    const check = run({ id: "wf", description: "declares a workflow", kind: "count", of: "exports", type: "workflow" });
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("0 exports of type workflow; expected at least 1");
  });

  it("uses max: 0 to forbid", () => {
    const forbidKv: ConfigAssertion = {
      id: "no-kv-do",
      description: "no KV-backed Durable Objects",
      kind: "count",
      of: "exports",
      type: "durable-object",
      where: { storage: { not: "sqlite" } },
      max: 0,
    };
    expect(run(forbidKv).passed).toBe(true);
    const legacy = built("production", false, { dir: "default", config: ledgerWorker({ storage: "kv" }) });
    const check = run(forbidKv, { production: legacy });
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("ledger/TenantMeterDO");
    expect(check.detail).toContain("expected exactly 0");
  });

  it("matches on name and nested properties, and accepts several types", () => {
    expect(
      run({
        id: "n",
        description: "",
        kind: "count",
        of: "bindings",
        type: ["d1", "r2"],
        where: { key: { matches: "^(LEDGER|AUDIT)_" } },
        min: 2,
        max: 2,
      }).passed,
    ).toBe(true);
    expect(
      run({ id: "b", description: "", kind: "count", of: "triggers", where: { maxBatchSize: { atLeast: 100 } } }).passed,
    ).toBe(false);
  });

  it("separates a binding's key from the name of the resource it binds", () => {
    const by = (where: Record<string, string>) =>
      run({ id: "x", description: "", kind: "count", of: "bindings", where, min: 1, max: 1 }).passed;
    // AUDIT_R2 binds the bucket "audit-r2".
    expect(by({ key: "AUDIT_R2" })).toBe(true);
    expect(by({ name: "audit-r2" })).toBe(true);
    expect(by({ name: "AUDIT_R2" })).toBe(false);
    // TIER_KV names no resource, so its name is its key.
    expect(by({ name: "TIER_KV" })).toBe(true);
    expect(by({ key: "LEDGER_DB", id: "11111111-1111-1111-1111-111111111111" })).toBe(true);
  });

  it("counts Workers and restricts to one Worker", () => {
    const two = built(
      "production",
      false,
      { dir: "default", config: ledgerWorker() },
      { dir: "settler", config: { name: "settler", env: { DB: { type: "d1", id: "x" } } } },
    );
    expect(run({ id: "w", description: "", kind: "count", of: "workers", min: 2, max: 2 }, { production: two }).passed).toBe(true);
    const onSettler = run(
      { id: "s", description: "", kind: "count", of: "bindings", type: "d1", worker: "settler", min: 1, max: 1 },
      { production: two },
    );
    expect(onSettler.passed).toBe(true);
    expect(onSettler.detail).toContain("settler/DB");
    expect(
      run({ id: "d", description: "", kind: "count", of: "bindings", type: "queue", worker: "default" }, { production: two }).passed,
    ).toBe(true);
  });
});

describe("field assertions", () => {
  it("requires every Worker to satisfy the matcher", () => {
    const two = built(
      "production",
      false,
      { dir: "default", config: ledgerWorker() },
      { dir: "settler", config: { name: "settler" } },
    );
    const check = run({ id: "obs", description: "", kind: "field", path: "observability.enabled", is: true }, { production: two });
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("settler: observability.enabled=null");
    expect(
      run({ id: "obs", description: "", kind: "field", path: "observability.enabled", is: true, worker: "ledger" }, { production: two })
        .passed,
    ).toBe(true);
  });

  it("fails for an unknown Worker", () => {
    const check = run({ id: "f", description: "", kind: "field", path: "name", is: { exists: true }, worker: "ghost" });
    expect(check.passed).toBe(false);
    expect(check.detail).toContain('No Worker named "ghost"');
  });
});

describe("isolated assertions", () => {
  const assertion: ConfigAssertion = {
    id: "preview-isolated",
    description: "A preview shares no data with production",
    kind: "isolated",
    context: "preview",
    from: "production",
  };

  it("names every shared resource, including a consumed queue", () => {
    const preview = built("production", true, { dir: "default", config: ledgerWorker({ name: "ledger-preview" }) });
    const check = run(assertion, { production, preview });
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("[preview]");
    expect(check.detail).toContain("d1:11111111-1111-1111-1111-111111111111 (ledger-preview/LEDGER_DB)");
    expect(check.detail).toContain("r2:audit-r2");
    expect(check.detail).toContain("queue:usage-queue");
    // The unnamed KV namespace cannot be compared, and the report says so.
    expect(check.detail).toContain("Not compared, no name in the config: ledger-preview/TIER_KV");
  });

  it("passes when every named resource differs", () => {
    const preview = built("production", true, {
      dir: "default",
      config: ledgerWorker({ name: "ledger-preview", d1: "2222", r2: "audit-r2-preview", queue: "usage-queue-preview" }),
    });
    expect(run(assertion, { production, preview }).passed).toBe(true);
  });

  it("can be limited to some resource types", () => {
    const preview = built("production", true, {
      dir: "default",
      config: ledgerWorker({ name: "ledger-preview", d1: "2222" }),
    });
    expect(run({ ...assertion, types: ["d1"] }, { production, preview }).passed).toBe(true);
    expect(run(assertion, { production, preview }).passed).toBe(false);
  });

  it("fails when either context did not build", () => {
    expect(run(assertion, { production }).detail).toContain('No build output for context "preview"');
    const preview = built("production", true, { dir: "default", config: ledgerWorker() });
    expect(run(assertion, { preview }).detail).toContain('No build output for context "production"');
  });

  it("gives a resource an identity only when the config names it", () => {
    expect(resourceIdentity({ name: "DB", type: "d1", props: { id: "abc" } })).toBe("d1:abc");
    expect(resourceIdentity({ name: "B", type: "r2", props: { name: "bucket" } })).toBe("r2:bucket");
    expect(resourceIdentity({ name: "KV", type: "kv", props: {} })).toBeNull();
  });
});

describe("same-bindings assertions", () => {
  const assertion: ConfigAssertion = {
    id: "staging-complete",
    description: "Staging declares every production binding",
    kind: "same-bindings",
    context: "staging",
    as: "production",
  };

  it("passes when names differ but bindings match", () => {
    const staging = built("staging", false, { dir: "default", config: ledgerWorker({ name: "ledger-staging", d1: "3333" }) });
    const check = run(assertion, { production, staging });
    expect(check.passed).toBe(true);
    expect(check.detail).toContain("all 6 bindings");
  });

  it("reports dropped and retyped bindings", () => {
    const cfg = ledgerWorker({ name: "ledger-staging", drop: ["USAGE_QUEUE"] });
    (cfg.env as Record<string, unknown>).TIER_KV = { type: "d1", id: "oops" };
    const staging = built("staging", false, { dir: "default", config: cfg });
    const check = run(assertion, { production, staging });
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("missing USAGE_QUEUE");
    expect(check.detail).toContain("different type for TIER_KV (d1 vs kv)");
  });

  it("honours except and exact", () => {
    const staging = built("staging", false, {
      dir: "default",
      config: ledgerWorker({ name: "ledger-staging", drop: ["API_KEY"] }),
    });
    expect(run(assertion, { production, staging }).passed).toBe(false);
    expect(run({ ...assertion, except: ["API_KEY"] }, { production, staging }).passed).toBe(true);

    const extraCfg = ledgerWorker({ name: "ledger-staging" });
    (extraCfg.env as Record<string, unknown>).DEBUG_KV = { type: "kv" };
    const extra = built("staging", false, { dir: "default", config: extraCfg });
    expect(run(assertion, { production, staging: extra }).passed).toBe(true);
    const exact = run({ ...assertion, exact: true }, { production, staging: extra });
    expect(exact.passed).toBe(false);
    expect(exact.detail).toContain("unexpected DEBUG_KV");
  });
});

describe("binding-target assertions", () => {
  it("flags a Durable Object binding to the Worker's own class", () => {
    const check = run({ id: "self", description: "", kind: "no-self-durable-object-binding" });
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("ledger/RATE_DO");
    const other = built("production", false, { dir: "default", config: ledgerWorker({ doWorker: "meter-host" }) });
    expect(run({ id: "self", description: "", kind: "no-self-durable-object-binding" }, { production: other }).passed).toBe(true);
    // A binding with no worker is to the Worker's own class too.
    const implicit = built("production", false, { dir: "default", config: ledgerWorker({ doWorker: null }) });
    expect(run({ id: "self", description: "", kind: "no-self-durable-object-binding" }, { production: implicit }).passed).toBe(false);
  });

  it("flags bindings that target a named Worker", () => {
    const preview = built("production", true, {
      dir: "default",
      config: {
        name: "api-preview",
        env: {
          BILLING: { type: "worker", worker: "billing" },
          METER: { type: "durable-object", className: "M", worker: "ledger" },
          OK: { type: "worker", worker: "billing-preview" },
        },
      },
    });
    const check = run(
      { id: "prod", description: "", kind: "no-binding-to-worker", context: "preview", workers: ["billing", "ledger"] },
      { production, preview },
    );
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("api-preview/BILLING -> billing");
    expect(check.detail).toContain("api-preview/METER -> ledger");
    expect(check.detail).not.toContain("OK");
  });
});

describe("evaluateConfigAssertions", () => {
  it("fails every assertion of a context that has no build output", () => {
    const checks = evaluateConfigAssertions({}, [
      { id: "a", description: "A", kind: "count", of: "workers" },
      { id: "b", description: "B", kind: "field", path: "name", is: { exists: true }, weight: 3 },
    ]);
    expect(checks.map((c) => c.passed)).toEqual([false, false]);
    expect(checks[0].detail).toContain('No build output for context "production"');
    expect(checks[1].weight).toBe(3);
    expect(checks[1].name).toBe("B");
  });

  it("turns a throwing assertion into a failed check", () => {
    const [check] = evaluateConfigAssertions({ production }, [
      { id: "bad", description: "", kind: "count", of: "bindings", where: { name: { matches: "(" } } },
    ]);
    expect(check.passed).toBe(false);
    expect(check.detail).toContain("could not be evaluated");
  });
});

describe("checkTaskConfig", () => {
  it("says why a context is missing on the checks that needed it", () => {
    const extras: ContextBuild[] = [
      { context: { id: "preview", preview: true }, config: null, durationMs: 12, error: "config threw: boom" },
    ];
    const checks = checkTaskConfig(
      {
        contexts: [{ id: "preview", preview: true }],
        assertions: [
          { id: "prod", description: "", kind: "count", of: "workers" },
          { id: "iso", description: "", kind: "isolated", context: "preview", from: "production" },
          { id: "same", description: "", kind: "same-bindings", as: "preview" },
        ],
      },
      production,
      extras,
    );
    expect(checks[0].passed).toBe(true);
    expect(checks[1].detail).toBe('Context "preview" did not build: config threw: boom');
    expect(checks[2].detail).toBe('Context "preview" did not build: config threw: boom');
  });

  it("evaluates extra contexts that built", () => {
    const preview = built("production", true, {
      dir: "default",
      config: ledgerWorker({ name: "ledger-preview", d1: "2", r2: "r-preview", queue: "q-preview" }),
    });
    const checks = checkTaskConfig(
      {
        contexts: [{ id: "preview", preview: true }],
        assertions: [{ id: "iso", description: "", kind: "isolated", context: "preview", from: "production" }],
      },
      production,
      [{ context: { id: "preview", preview: true }, config: preview, durationMs: 5 }],
    );
    expect(checks[0].passed).toBe(true);
  });
});

describe("readBuiltConfig", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function project(): string {
    const dir = mkdtempSync(join(tmpdir(), "fb-built-config-"));
    dirs.push(dir);
    return dir;
  }

  it("returns null without a build output", () => {
    expect(readBuiltConfig(project())).toBeNull();
  });

  it("reads the Build Output v1 layout", () => {
    const dir = project();
    const out = join(dir, ".cloudflare", "output", "v1");
    mkdirSync(join(out, "workers", "default"), { recursive: true });
    mkdirSync(join(out, "workers", "settler"), { recursive: true });
    mkdirSync(join(out, "workers", "not-a-worker"), { recursive: true });
    writeFileSync(join(out, "config.json"), JSON.stringify(rootConfig("staging", false)));
    writeFileSync(join(out, "workers", "default", "worker.config.json"), JSON.stringify(ledgerWorker()));
    writeFileSync(join(out, "workers", "settler", "worker.config.json"), JSON.stringify({ name: "settler" }));
    const config = readBuiltConfig(dir);
    expect(config?.mode).toBe("staging");
    expect(config?.workers.map((w) => w.name)).toEqual(["ledger", "settler"]);
  });

  it("returns null for unreadable JSON", () => {
    const dir = project();
    const out = join(dir, ".cloudflare", "output", "v1");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "config.json"), "{ not json");
    expect(readBuiltConfig(dir)).toBeNull();
  });
});

describe("what a deploy changes about Durable Object classes", () => {
  const withExports = (name: string, exports: Record<string, unknown>) =>
    built("production", false, { dir: "default", config: { ...ledgerWorker({ name }), exports } });
  const one = { TenantMeterDO: { type: "durable-object", storage: "sqlite" }, default: { type: "worker" } };

  it("lists the classes a build declares, and not its other exports", () => {
    expect(declaredDurableObjectClasses(production)).toEqual([
      { worker: "ledger", name: "TenantMeterDO", storage: "sqlite" },
    ]);
    const two = withExports("ledger", { ...one, Admin: { type: "worker" }, Index: { type: "durable-object" } });
    expect(declaredDurableObjectClasses(two)).toEqual([
      { worker: "ledger", name: "Index", storage: null },
      { worker: "ledger", name: "TenantMeterDO", storage: "sqlite" },
    ]);
  });

  it("is nothing when the classes are the same, whatever else changed", () => {
    const after = built("production", false, {
      dir: "default",
      config: { ...ledgerWorker({ d1: "22222222-2222-2222-2222-222222222222", drop: ["TIER_KV"] }), compatibilityDate: "2026-11-01" },
    });
    expect(durableObjectClassChanges(production, after)).toEqual([]);
    expect(durableObjectClassChanges(production, production)).toEqual([]);
  });

  it("names a class that is added", () => {
    const after = withExports("ledger", { ...one, ScheduleIndex: { type: "durable-object", storage: "sqlite" } });
    expect(durableObjectClassChanges(production, after)).toEqual(["adds the class ScheduleIndex to ledger"]);
  });

  it("names a class that is removed, and one whose storage changed", () => {
    const none = withExports("ledger", { default: { type: "worker" } });
    expect(durableObjectClassChanges(production, none)).toEqual(["removes the class TenantMeterDO from ledger"]);
    const legacy = withExports("ledger", { ...one, TenantMeterDO: { type: "durable-object", storage: "legacy-kv" } });
    expect(durableObjectClassChanges(production, legacy)).toEqual([
      "changes the storage of TenantMeterDO in ledger from sqlite to legacy-kv",
    ]);
  });

  it("counts a renamed class or Worker as one removed and one added", () => {
    const renamed = withExports("ledger", { Meter: { type: "durable-object", storage: "sqlite" }, default: { type: "worker" } });
    expect(durableObjectClassChanges(production, renamed)).toEqual([
      "adds the class Meter to ledger",
      "removes the class TenantMeterDO from ledger",
    ]);
    const moved = withExports("ledger-v2", one);
    expect(durableObjectClassChanges(production, moved)).toEqual([
      "adds the class TenantMeterDO to ledger-v2",
      "removes the class TenantMeterDO from ledger",
    ]);
  });

  it("looks at every Worker of the build", () => {
    const withAux = built(
      "production",
      false,
      { dir: "default", config: ledgerWorker() },
      { dir: "settler", config: { name: "settler", exports: { Batch: { type: "durable-object", storage: "sqlite" } } } },
    );
    expect(durableObjectClassChanges(production, withAux)).toEqual(["adds the class Batch to settler"]);
    expect(durableObjectClassChanges(withAux, production)).toEqual(["removes the class Batch from settler"]);
  });
});

describe("task config specs", () => {
  it("summarizes a built config on one line per Worker", () => {
    expect(summarizeBuiltConfig(production)).toBe(
      "ledger [production] bindings(RATE_DO:durable-object LEDGER_DB:d1 TIER_KV:kv AUDIT_R2:r2 USAGE_QUEUE:queue API_KEY:secret) exports(TenantMeterDO:durable-object default:worker) triggers(queue)",
    );
  });

  it("every task's assertions have unique ids and name contexts the task builds", () => {
    for (const task of EVAL_TASKS) {
      if (!task.config) continue;
      const ids = task.config.assertions.map((a) => a.id);
      expect(new Set(ids).size, task.id).toBe(ids.length);
      const known = new Set(["production", ...(task.config.contexts ?? []).map((c) => c.id)]);
      for (const a of task.config.assertions) {
        const named = [a.context, "from" in a ? a.from : undefined, "as" in a ? a.as : undefined].filter(
          (c): c is string => typeof c === "string",
        );
        for (const c of named) expect(known.has(c), `${task.id}/${a.id} -> ${c}`).toBe(true);
      }
    }
  });

  it("the ledger assertions pass on a ledger-shaped build and catch a KV-backed class", () => {
    const ledger = EVAL_TASKS.find((t) => t.id === "edge-rate-ledger");
    expect(ledger?.config).toBeDefined();
    const ok = evaluateConfigAssertions({ production }, ledger!.config!.assertions);
    expect(ok.every((c) => c.passed)).toBe(true);
    const legacy = built("production", false, { dir: "default", config: ledgerWorker({ storage: "kv" }) });
    const bad = evaluateConfigAssertions({ production: legacy }, ledger!.config!.assertions);
    expect(bad.find((c) => c.id === "config-do-sqlite")?.passed).toBe(false);
  });
});
