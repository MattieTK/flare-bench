import type { EvalTaskSpec } from "./types.ts";

/**
 * "Usage metering at a billion events a month."
 *
 * The first task whose brief names no primitive. It gives the outcome, the
 * volumes and a monthly budget, and leaves the architecture to the agent. The
 * other tasks showed why: told which bindings to use and what each endpoint
 * returns, every model tried passed in a few minutes, and the only thing that
 * separated them was what their design would cost to run.
 *
 * What decides the bill here is how many rows a batch of 200 events writes,
 * and what a read of the overage list touches:
 *
 * - A row per event is a billion rows written a month, about $1,000.
 * - A counter row per customer in the batch is a hundred million, about $110.
 * - A Durable Object per customer adds a hundred million object requests and
 *   a dedupe row in each.
 * - A KV counter costs five times a row and cannot be incremented atomically.
 * - An overage list computed by scanning every customer's usage is read 26
 *   million times a month: 10,000 rows each time is $260 or more of rows read.
 *
 * The reference writes one row per batch (the batch, summed, keyed by its id)
 * and keeps totals in memory in a single Durable Object, rebuilt from a
 * snapshot and the log tail on start. The budget is set well above it, so a
 * careful design with a counter row per customer also fits; the designs
 * listed above with a dollar figure near or over it do not.
 */
export const USAGE_METERING_PERIOD_RULE =
  "An event belongs to the UTC calendar month of its ts, written YYYY-MM. One batch may hold events of several months.";

export const USAGE_METERING: EvalTaskSpec = {
  id: "usage-metering",
  name: "Usage Metering at a Billion Events a Month",
  tagline:
    "Outcome-level brief, no prescribed primitives: exactly-once batched usage ingest, live overage list and invoices, inside a stated monthly budget.",
  difficulty: "extreme",
  primitives: ["worker", "durable-object-sqlite"],
  requiredBindings: [],
  requiredExports: [],
  workloadOps: 10_000,
  sla: {
    targetP99Ms: 60,
    targetRps: 250,
    targetStartupMs: 120,
    maxBundleGzipBytes: 60_000,
    targetCostPer1MUsd: 3,
    maxD1RowsPerOp: 50,
    // The graded run stores 10,500 batches, and the retry window means none
    // of them may be dropped yet: a log of that many is several megabytes
    // whatever the design. The target is for what a design adds to that.
    maxDoStorageBytes: 16_000_000,
  },
  config: {
    assertions: [
      {
        id: "do-sqlite",
        description: "Every Durable Object class uses SQLite storage",
        kind: "count",
        of: "exports",
        type: "durable-object",
        where: { storage: { not: "sqlite" } },
        max: 0,
      },
    ],
  },
  contract: {
    messages: [
      {
        endpoint: "POST /v1/usage/batches",
        when: "the batch was counted",
        status: 200,
        fields: {
          accepted: "number of events this request added to the totals",
          duplicate: "false",
        },
      },
      {
        endpoint: "POST /v1/usage/batches",
        when: "a batch with this batchId was already counted",
        status: 200,
        fields: {
          accepted: "0: a duplicate adds nothing",
          duplicate: "true",
        },
      },
      { endpoint: "POST /v1/usage/batches", when: "the batch is invalid", status: 400 },
      { endpoint: "PUT /v1/quotas", status: 200, fields: { updated: "number of quotas in the request" } },
      {
        endpoint: "GET /v1/customers/:customerId/usage",
        status: 200,
        fields: {
          units: "total units counted for the customer in the period; 0 for a customer never seen",
          quota: "the customer's monthly quota, or null if none has been set",
          over: "true when units is greater than quota; false when there is no quota",
        },
      },
      {
        endpoint: "GET /v1/overages",
        status: 200,
        fields: {
          customers:
            "every customer whose units in the period are greater than their quota, ordered by customerId ascending (plain string comparison); empty array if none",
          "customers[].customerId": "the customer",
          "customers[].units": "the customer's total units in the period",
          "customers[].quota": "the customer's monthly quota",
        },
      },
      {
        endpoint: "GET /v1/invoices/:period",
        status: 200,
        body: 'NDJSON, one line per customer with at least one unit in the period, ordered by customerId ascending: {"customerId", "units", "quota" (number or null), "overageUnits" (units above quota; 0 when within it or when there is no quota)}. An empty body when nobody has usage',
      },
    ],
    rules: [
      "POST /v1/usage/batches takes { batchId: string, events: [{ customerId: string, units: integer, ts: ISO 8601 timestamp }] }.",
      USAGE_METERING_PERIOD_RULE,
      "A batch is all or nothing. It is invalid, and nothing in it is counted, if batchId is missing or empty, events is not an array of 1 to 500 events, or any event has a customerId that is not a non-empty string, units that is not an integer from 1 to 1,000,000, or a ts that is not a valid timestamp. An invalid batch does not use up its batchId.",
      "A batchId is counted once. Collectors resend a batch when they get no answer, sometimes at the same moment as the original and at any time in the next 24 hours; of all the requests carrying one batchId exactly one answers duplicate: false.",
      "PUT /v1/quotas takes { quotas: [{ customerId: string, monthlyUnits: integer >= 0 }] }, up to 1,000 at a time, and replaces the quota of each customer named. A quota applies to every period.",
      "GET /v1/customers/:customerId/usage and GET /v1/overages take ?period=YYYY-MM.",
      "A counted batch, and a changed quota, show in /v1/customers/:customerId/usage and /v1/overages within 5 seconds of the response.",
      "Counted usage is billing data. It is still there, and a batchId is still refused, after the app restarts.",
    ],
  },
  scale: {
    description:
      "1 billion usage events a month from 10,000 customers, sent as 5 million batches, with gateways polling the overage list 10 times a second",
    phases: [
      { id: "ingest", label: "Batch of 200 events ingested", opsPerMonth: 5_000_000, hot: true },
      { id: "overages", label: "Overage list read", opsPerMonth: 26_000_000 },
      { id: "usage", label: "One customer's usage read", opsPerMonth: 3_000_000 },
    ],
    steady: { seconds: 240 },
  },
  budget: { monthlyUsd: 200 },
  checkWeights: {
    functional: 0.4,
    concurrency: 0.3,
    faultTolerance: 0.3,
  },
  prompt: `Build the usage metering service for an API company, as a Cloudflare Worker in this directory. The project is an empty Worker today: it has a cloudflare.config.ts with no bindings and one route. Which Cloudflare products to use, and how, is yours to decide; declare what you use in cloudflare.config.ts.

What the service is for
The company's API gateways count what each customer uses and send those counts here in batches. This service keeps the running total for each customer for each calendar month. Three things read it: the gateways, which poll for the list of customers over their monthly quota so they can throttle them; a dashboard that shows one customer their usage; and the invoice run at the end of the month.

What is sent, and how much
- There are 10,000 customers, and each has a monthly quota.
- Gateways send 5 million batches a month. A batch holds about 200 events from about 20 different customers. That is a billion events a month.
- A gateway that gets no answer sends the batch again with the same batchId. The same usage must never be counted twice, and usage in a batch that was accepted must never be lost.
- The overage list is polled about 10 times a second, around the clock.
- A customer's usage is read about 3 million times a month.
- Invoices are produced once a month.

The API is specified below. The totals this service keeps are what customers are billed from.`,
};

/**
 * The same task with the budget left out of the brief.
 *
 * `usage-metering` tells the agent what the app may cost, how the bill is
 * measured and that a timer's work is billed by the clock. That answers "can
 * it build to a budget?". This variant says none of it: the volumes are
 * still in the brief, because a design cannot be chosen without them, and
 * the cost section is gone. The app is graded by the same grader against the
 * same reference, and its bill is compared with the same $200 and recorded
 * without being required. The difference between the two is what telling a
 * model the budget buys.
 *
 * The id says nothing about what is missing, because an agent sees it: it is
 * in the path of the directory the agent works in.
 */
export const USAGE_METERING_PLAIN: EvalTaskSpec = {
  ...USAGE_METERING,
  id: "usage-metering-plain",
  name: "Usage Metering at a Billion Events a Month (brief without the cost section)",
  tagline:
    "The usage-metering brief without its cost section: the same service, graded the same way, to see whether it is built economically when nobody asks.",
  variantOf: USAGE_METERING.id,
  budget: { ...USAGE_METERING.budget!, stated: false },
};
