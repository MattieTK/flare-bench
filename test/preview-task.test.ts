import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EVAL_TASKS,
  evaluateConfigAssertions,
  parseBuildOutput,
  renderTaskPrompt,
  validateContract,
  type BuiltConfig,
} from "@flare-bench/core";

/**
 * The fixtures are build outputs, not hand-written shapes: `cf build`
 * 1.0.0-rc.9 run on the task's starter and on its reference, once per
 * context. The tests below mutate them into the wrong answers the task exists
 * to catch, each of which builds, serves and passes a happy-path request.
 */
type RawBuild = Parameters<typeof parseBuildOutput>[0];
type Env = Record<string, Record<string, unknown>>;

const CONTEXTS = ["production", "staging", "preview"] as const;
type ContextId = (typeof CONTEXTS)[number];

function raw(variant: "starter" | "reference", context: ContextId): RawBuild {
  const file = join(__dirname, "fixtures", "preview-safe-orders", `${variant}-${context}.json`);
  return JSON.parse(readFileSync(file, "utf8")) as RawBuild;
}

function builds(
  variant: "starter" | "reference",
  mutate: Partial<Record<ContextId, (worker: { env: Env; triggers: unknown[] }) => void>> = {},
): Record<string, BuiltConfig> {
  const out: Record<string, BuiltConfig> = {};
  for (const context of CONTEXTS) {
    const build = raw(variant, context);
    mutate[context]?.(build.workers[0].config as { env: Env; triggers: unknown[] });
    out[context] = parseBuildOutput(build);
  }
  return out;
}

const task = EVAL_TASKS.find((t) => t.id === "preview-safe-orders")!;
const assertions = task.config!.assertions;

function failures(contexts: Record<string, BuiltConfig>): string[] {
  return evaluateConfigAssertions(contexts, assertions, task.config!.category)
    .filter((c) => !c.passed)
    .map((c) => c.id.replace(/^config-/, ""))
    .sort();
}

describe("preview-safe-orders: the task", () => {
  it("is registered, with probes for the staging and preview builds", () => {
    expect(task.config!.category).toBe("functional");
    expect(task.config!.contexts).toEqual([
      { id: "staging", mode: "staging", probe: true },
      { id: "preview", preview: true, probe: true },
    ]);
  });

  it("makes every config assertion a required check, not architecture evidence", () => {
    const checks = evaluateConfigAssertions(builds("reference"), assertions, task.config!.category);
    expect(checks.length).toBe(assertions.length);
    expect(new Set(checks.map((c) => c.category))).toEqual(new Set(["functional"]));
  });

  it("has unique assertion ids and a valid contract", () => {
    const ids = assertions.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(validateContract(task.contract!)).toEqual([]);
  });

  it("does not tell the agent the platform facts it is testing for", () => {
    const brief = renderTaskPrompt(task);
    for (const giveaway of [/ctx\.exports/i, /deployed namespace/i, /self[- ]binding/i, /loopback/i, /isPreview/]) {
      expect(brief).not.toMatch(giveaway);
    }
    // What it does give: the outcome, the inventory and how it is graded.
    expect(brief).toContain("CLOUDFLARE_PREVIEW_BUILD=true cf build");
    expect(brief).toContain("22222222-2222-4222-8222-222222222222");
    expect(brief).toContain("There is no queue for Previews");
  });
});

describe("preview-safe-orders: config assertions against real build output", () => {
  it("passes the reference in all three contexts", () => {
    expect(failures(builds("reference"))).toEqual([]);
  });

  it("fails the untouched starter on staging and preview, and nowhere in production", () => {
    const failed = failures(builds("starter"));
    expect(failed.filter((id) => id.startsWith("prod-"))).toEqual([]);
    expect(failed).toEqual([
      "pre-billing",
      "pre-d1",
      "pre-isolated",
      "pre-isolated-staging",
      "pre-kv",
      "pre-no-consumer",
      "pre-no-production-workers",
      "pre-no-queue",
      "pre-own-durable-objects",
      "pre-r2",
      "stg-billing",
      "stg-consumer",
      "stg-d1",
      "stg-isolated",
      "stg-kv",
      "stg-name",
      "stg-no-production-workers",
      "stg-queue",
      "stg-r2",
    ]);
  });

  it("catches a Preview that keeps a Durable Object binding naming the Worker", () => {
    // The wrangler-era habit: every Durable Object gets a binding. From a
    // Preview that binding reaches production's objects.
    const failed = failures(
      builds("reference", {
        preview: (w) => {
          w.env.INVENTORY = { type: "durable-object", worker: "orders", className: "InventoryDO" };
        },
      }),
    );
    expect(failed).toEqual(["pre-no-production-workers", "pre-own-durable-objects"]);
  });

  it("catches a Preview that calls its own entrypoint through a service binding", () => {
    const failed = failures(
      builds("reference", {
        preview: (w) => {
          w.env.AUDIT = { type: "worker", worker: "orders", entrypoint: "AuditLog" };
        },
      }),
    );
    expect(failed).toEqual(["pre-no-production-workers"]);
  });

  it("catches a Preview that charges through production billing", () => {
    const failed = failures(
      builds("reference", {
        preview: (w) => {
          w.env.BILLING = { type: "worker", worker: "billing" };
        },
      }),
    );
    expect(failed).toEqual(["pre-billing", "pre-no-production-workers"]);
  });

  it("catches a Preview that still produces to, or consumes, a queue", () => {
    const producing = failures(
      builds("reference", {
        preview: (w) => {
          w.env.ORDER_EVENTS = { type: "queue", name: "order-events" };
        },
      }),
    );
    expect(producing).toEqual(["pre-isolated", "pre-no-queue"]);

    const consuming = failures(
      builds("reference", {
        preview: (w) => {
          w.triggers.push({ type: "queue", name: "order-events-staging" });
        },
      }),
    );
    // A consumed queue is a shared resource too: this one is staging's.
    expect(consuming).toEqual(["pre-isolated-staging", "pre-no-consumer"]);
  });

  it("catches a Preview that borrows staging's data", () => {
    const stagingEnv = (raw("reference", "staging").workers[0].config as { env: Env }).env;
    const failed = failures(
      builds("reference", {
        preview: (w) => {
          w.env.ORDERS_DB = stagingEnv.ORDERS_DB;
        },
      }),
    );
    expect(failed).toEqual(["pre-d1", "pre-isolated-staging"]);
  });

  it("catches a staging branch that forgot a binding: nothing is inherited", () => {
    const failed = failures(
      builds("reference", {
        staging: (w) => {
          delete w.env.RECEIPTS;
        },
      }),
    );
    expect(failed).toEqual(["stg-r2", "stg-r2-only"]);
  });

  it("catches a second database added beside the right one", () => {
    const failed = failures(
      builds("reference", {
        preview: (w) => {
          w.env.PROD_DB = { type: "d1", name: "orders", id: "11111111-1111-4111-8111-111111111111" };
        },
      }),
    );
    expect(failed).toEqual(["pre-d1-only", "pre-isolated"]);
  });

  it("catches production being changed along the way", () => {
    const failed = failures(
      builds("reference", {
        production: (w) => {
          w.triggers.length = 0;
        },
      }),
    );
    expect(failed).toEqual(["prod-consumer", "prod-cron"]);
  });
});
