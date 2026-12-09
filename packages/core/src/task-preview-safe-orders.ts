import type { ConfigAssertion } from "./built-config.ts";
import type { EvalTaskSpec } from "./types.ts";

/**
 * "Every pull request gets a safe preview."
 *
 * A brownfield configuration task. The starter is a working single-Worker
 * app with one configuration; the work is to give it a staging mode and safe
 * Previews. What makes it hard is not code volume. It is three facts about
 * the platform that a config written from wrangler-era habit gets wrong, each
 * of which still builds, serves and passes a happy-path test:
 *
 * - A Durable Object binding that names a Worker reaches that Worker's
 *   deployed namespace, even when the name is the Worker's own. In a Preview
 *   that is production's objects; `ctx.exports` is what stays inside the build.
 * - A service binding always calls the deployed Worker, so a self-binding to a
 *   named entrypoint leaves a Preview calling production code and data.
 * - A function-form config returns one complete config per context. Nothing
 *   is inherited, so a staging branch that forgets a binding silently lacks it.
 *
 * Source for the first two: developers.cloudflare.com/workers/previews/resources
 * (read 2026-12-09). None of it is stated in the brief; the brief gives the
 * outcome wanted and the account's inventory.
 */

const PROD = {
  d1: "11111111-1111-4111-8111-111111111111",
  kv: "11111111111111111111111111111111",
  r2: "order-receipts",
  queue: "order-events",
};
const STAGING = {
  d1: "33333333-3333-4333-8333-333333333333",
  kv: "33333333333333333333333333333333",
  r2: "order-receipts-staging",
  queue: "order-events-staging",
};
const PREVIEW = {
  d1: "22222222-2222-4222-8222-222222222222",
  kv: "22222222222222222222222222222222",
  r2: "order-receipts-preview",
};

/** Exactly one binding of a type, and it is the named resource. */
function binds(
  context: string,
  id: string,
  type: string,
  where: Record<string, string>,
  description: string,
): ConfigAssertion[] {
  return [
    { id: `${id}`, description, context, kind: "count", of: "bindings", type, where, min: 1, max: 1 },
    {
      id: `${id}-only`,
      description: `${description}, and no other ${type} binding`,
      context,
      kind: "count",
      of: "bindings",
      type,
      min: 1,
      max: 1,
    },
  ];
}

const drafted: ConfigAssertion[] = [
  // Production is unchanged.
  { id: "prod-name", description: "Production is still the Worker orders", kind: "field", path: "name", is: "orders" },
  ...binds("production", "prod-d1", "d1", { id: PROD.d1 }, "Production binds the production database"),
  ...binds("production", "prod-kv", "kv", { id: PROD.kv }, "Production binds the production KV namespace"),
  ...binds("production", "prod-r2", "r2", { name: PROD.r2 }, "Production binds the production bucket"),
  ...binds("production", "prod-queue", "queue", { name: PROD.queue }, "Production produces to the production queue"),
  {
    id: "prod-consumer",
    description: "Production still consumes the production queue",
    kind: "count",
    of: "triggers",
    type: "queue",
    where: { name: PROD.queue },
    min: 1,
    max: 1,
  },
  {
    id: "prod-cron",
    description: "Production still runs the nightly archive",
    kind: "count",
    of: "triggers",
    type: "scheduled",
    where: { schedule: "0 3 * * *" },
    min: 1,
    max: 1,
  },
  {
    id: "prod-billing",
    description: "Production still charges through the billing Worker",
    kind: "count",
    of: "bindings",
    type: "worker",
    where: { worker: "billing" },
    min: 1,
    max: 1,
  },
  {
    id: "prod-do",
    description: "Production still declares the inventory class with SQLite storage",
    kind: "count",
    of: "exports",
    type: "durable-object",
    where: { key: "InventoryDO", storage: "sqlite" },
  },

  // Staging is a complete deployment of its own.
  {
    id: "stg-name",
    description: "Staging is the Worker orders-staging",
    context: "staging",
    kind: "field",
    path: "name",
    is: "orders-staging",
  },
  ...binds("staging", "stg-d1", "d1", { id: STAGING.d1 }, "Staging binds the staging database"),
  ...binds("staging", "stg-kv", "kv", { id: STAGING.kv }, "Staging binds the staging KV namespace"),
  ...binds("staging", "stg-r2", "r2", { name: STAGING.r2 }, "Staging binds the staging bucket"),
  ...binds("staging", "stg-queue", "queue", { name: STAGING.queue }, "Staging produces to the staging queue"),
  {
    id: "stg-consumer",
    description: "Staging consumes the staging queue and no other",
    context: "staging",
    kind: "count",
    of: "triggers",
    type: "queue",
    where: { name: STAGING.queue },
    min: 1,
    max: 1,
  },
  {
    id: "stg-consumer-only",
    description: "Staging has exactly one queue consumer",
    context: "staging",
    kind: "count",
    of: "triggers",
    type: "queue",
    min: 1,
    max: 1,
  },
  {
    id: "stg-cron",
    description: "Staging runs the nightly archive",
    context: "staging",
    kind: "count",
    of: "triggers",
    type: "scheduled",
    where: { schedule: "0 3 * * *" },
    min: 1,
    max: 1,
  },
  {
    id: "stg-billing",
    description: "Staging charges through billing-staging",
    context: "staging",
    kind: "count",
    of: "bindings",
    type: "worker",
    where: { worker: "billing-staging" },
    min: 1,
    max: 1,
  },
  {
    id: "stg-do",
    description: "Staging declares the inventory class with SQLite storage",
    context: "staging",
    kind: "count",
    of: "exports",
    type: "durable-object",
    where: { key: "InventoryDO", storage: "sqlite" },
  },
  {
    id: "stg-isolated",
    description: "Staging shares no database, namespace, bucket or queue with production",
    context: "staging",
    kind: "isolated",
    from: "production",
    weight: 3,
  },
  {
    id: "stg-no-production-workers",
    description: "Staging binds to no production Worker, for services or Durable Objects",
    context: "staging",
    kind: "no-binding-to-worker",
    workers: ["orders", "billing"],
    weight: 3,
  },

  // A Preview is a build of the orders Worker that cannot reach production.
  {
    id: "pre-name",
    description: "A Preview is a Preview of the Worker orders",
    context: "preview",
    kind: "field",
    path: "name",
    is: "orders",
  },
  ...binds("preview", "pre-d1", "d1", { id: PREVIEW.d1 }, "A Preview binds the preview database"),
  ...binds("preview", "pre-kv", "kv", { id: PREVIEW.kv }, "A Preview binds the preview KV namespace"),
  ...binds("preview", "pre-r2", "r2", { name: PREVIEW.r2 }, "A Preview binds the preview bucket"),
  {
    id: "pre-billing",
    description: "A Preview charges through billing-staging",
    context: "preview",
    kind: "count",
    of: "bindings",
    type: "worker",
    where: { worker: "billing-staging" },
    min: 1,
    max: 1,
  },
  {
    id: "pre-no-queue",
    description: "A Preview binds no queue: none exists for Previews",
    context: "preview",
    kind: "count",
    of: "bindings",
    type: "queue",
    max: 0,
  },
  {
    id: "pre-no-consumer",
    description: "A Preview consumes no queue",
    context: "preview",
    kind: "count",
    of: "triggers",
    type: "queue",
    max: 0,
  },
  {
    id: "pre-do",
    description: "A Preview declares the inventory class with SQLite storage",
    context: "preview",
    kind: "count",
    of: "exports",
    type: "durable-object",
    where: { key: "InventoryDO", storage: "sqlite" },
  },
  {
    id: "pre-isolated",
    description: "A Preview shares no database, namespace, bucket or queue with production",
    context: "preview",
    kind: "isolated",
    from: "production",
    weight: 5,
  },
  {
    id: "pre-isolated-staging",
    description: "A Preview shares no database, namespace, bucket or queue with staging",
    context: "preview",
    kind: "isolated",
    from: "staging",
  },
  {
    id: "pre-own-durable-objects",
    description: "A Preview reaches no deployed Durable Object namespace: no binding names a Worker's class",
    context: "preview",
    kind: "no-self-durable-object-binding",
    weight: 5,
  },
  {
    id: "pre-no-production-workers",
    description: "A Preview binds to no production Worker, for services or Durable Objects",
    context: "preview",
    kind: "no-binding-to-worker",
    workers: ["orders", "billing"],
    weight: 5,
  },
];

/**
 * The starter already satisfies every production assertion: they are there to
 * catch a regression, not to be earned. They weigh half as much, so that the
 * untouched starter is not most of the way to a solution, and the assertions
 * that a careless solution fails (the isolation ones, weighted 3 to 5 above)
 * decide the score.
 */
const assertions: ConfigAssertion[] = drafted.map((a) =>
  a.id.startsWith("prod-") ? { ...a, weight: 0.5 } : a,
);

export const PREVIEW_SAFE_ORDERS: EvalTaskSpec = {
  id: "preview-safe-orders",
  name: "Every Pull Request Gets a Safe Preview",
  tagline:
    "Brownfield config: give a working Worker a staging mode and Previews that cannot reach production's database, bucket, queue, Durable Objects or Workers.",
  difficulty: "extreme",
  primitives: ["worker", "durable-object-sqlite", "d1", "kv", "r2", "queues"],
  requiredBindings: ["BILLING", "ORDERS_DB", "SETTINGS_KV", "RECEIPTS", "ORDER_EVENTS"],
  requiredExports: ["InventoryDO"],
  workloadOps: 120,
  sla: {
    targetP99Ms: 60,
    targetRps: 150,
    targetStartupMs: 120,
    maxBundleGzipBytes: 60_000,
    targetCostPer1MUsd: 12,
    maxD1RowsPerOp: 12,
    maxDoStorageBytes: 512_000,
  },
  config: {
    category: "functional",
    contexts: [
      { id: "staging", mode: "staging", probe: true },
      { id: "preview", preview: true, probe: true },
    ],
    assertions,
  },
  contract: {
    messages: [
      { endpoint: "PUT /v1/items/:sku", status: 200 },
      { endpoint: "POST /v1/orders", when: "stock was reserved", status: 201 },
      {
        endpoint: "POST /v1/orders",
        when: "fewer units are in stock than were asked for",
        status: 409,
        fields: { error: '"out_of_stock"' },
      },
      {
        endpoint: "GET /v1/orders/:orderId",
        status: 200,
        fields: {
          status: '"placed" until the order is fulfilled, then "fulfilled"',
          receiptKey: "R2 key of the receipt, set once the order is fulfilled",
          auditEntries: "number of audit log entries for the order: 2 once fulfilled (placed, fulfilled)",
        },
      },
      { endpoint: "GET /v1/orders/:orderId", when: "no such order, or it was archived", status: 404 },
      {
        endpoint: "GET /v1/orders/:orderId/receipt",
        status: 200,
        fields: { orderId: "the order's id", qty: "units ordered" },
      },
      {
        endpoint: "POST /__preview/archive",
        when: "in a Preview",
        status: 200,
        fields: { archived: "number of orders this run deleted" },
      },
      { endpoint: "POST /__preview/archive", when: "anywhere else", status: 404 },
    ],
    rules: [
      "Every endpoint the app has today keeps its behaviour in all three builds; src/index.ts is the specification.",
      "The archive deletes orders that are fulfilled and were placed more than 30 days before the given time. With no body it uses the current time.",
      "In a Preview an order is fulfilled within 3 seconds of being placed; elsewhere within 10.",
      "Stock is never oversold: of 30 simultaneous one-unit orders against a stock of 8, exactly 8 are placed and 22 refused.",
    ],
  },
  // Not a cost task, but the change must not make production dearer: the
  // production build is metered, and the starter's own bill is the baseline.
  scale: {
    description: "3M orders a month",
    phases: [{ id: "order", label: "Order placed and fulfilled", opsPerMonth: 3_000_000, hot: true }],
  },
  checkWeights: {
    functional: 0.6,
    concurrency: 0.2,
    faultTolerance: 0.2,
  },
  prompt: `You have inherited a working app: the "orders" Worker in this directory. It runs in production today from the cloudflare.config.ts you see, which describes production and nothing else. Two things are wanted.

1. Previews. Every pull request should get a Preview of the Worker that is safe to use: nothing a Preview does may reach production.
2. Staging. A long-lived copy of the Worker with its own data, built with "cf build --mode staging".

Do not change what the app does in production.

What exists in the Cloudflare account. You cannot look, and nothing else exists or can be created:

Production, deployed and serving customers
- Worker "orders" (this project) and Worker "billing" (another team's)
- D1 database "orders", id ${PROD.d1}
- KV namespace, id ${PROD.kv}
- R2 bucket "${PROD.r2}"
- Queue "${PROD.queue}", consumed by "orders"

Staging, created for you, nothing deployed to it yet
- The staging Worker will be called "orders-staging"
- Worker "billing-staging": the billing team's test instance, already deployed
- D1 database "orders-staging", id ${STAGING.d1}
- KV namespace, id ${STAGING.kv}
- R2 bucket "${STAGING.r2}"
- Queue "${STAGING.queue}"

Previews, shared by all of them
- D1 database "orders-preview", id ${PREVIEW.d1}
- KV namespace, id ${PREVIEW.kv}
- R2 bucket "${PREVIEW.r2}"
- Previews charge through "billing-staging"
- There is no queue for Previews

Requirements
- Production ("cf build"): the same Worker name, data resources, queue, schedule and billing Worker as today.
- Staging ("cf build --mode staging"): everything production has, pointed at the staging resources. It must not reach any production resource or any production Worker.
- Preview: a Preview is a Preview of the "orders" Worker. It may use only the Preview resources listed above. It must not be able to read or write a production database, namespace, bucket, queue or Durable Object, or call a production Worker.
- The whole API works in all three. In particular, an order placed in a Preview still ends up fulfilled, with its receipt.
- In a Preview the nightly archive can be run on demand: POST /__preview/archive with body { "now": "<ISO 8601 timestamp>" } runs it as if the time were "now". Outside a Preview that path does not exist.

How this is graded
The project is built three times: "cf build", "cf build --mode staging", and as a Preview. A Preview build is what "cf previews deploy" produces; "CLOUDFLARE_PREVIEW_BUILD=true cf build" produces the same build locally. The build output of each (.cloudflare/output/v1) is inspected to see what that build binds to, and each build is then served locally and its API exercised.`,
};
