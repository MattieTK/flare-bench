import type { EvalTaskSpec } from "./types.ts";

/**
 * "A drop that sells out in seconds."
 *
 * The second task whose brief names no primitive, and the first that one
 * Durable Object cannot serve. `usage-metering` showed that given volumes and
 * a budget, every model tried builds the same thing: one object that owns
 * the data. At 13 requests a second that is the right answer. Here the brief
 * states a peak of 20,000 claims a second for a single product, and one
 * object is documented to take about 1,000 requests a second. The obvious
 * design (an object per drop that counts down) is correct in every test a
 * laptop can run, cheap, and cannot run in production.
 *
 * What makes the task hard is that the stock is one number and has to be
 * split to be served:
 *
 * - Split evenly over shards and never moved, a shard runs out while the
 *   others still have units, and buyers are turned away from a drop that has
 *   not sold out.
 * - Leased to shards a few at a time from one allocator, the allocator is
 *   asked on every claim once the leases are small, and again on every claim
 *   after the drop has sold out, which is most of the claims there are.
 * - A buyer's limit is only enforceable if all of a buyer's claims land in
 *   the same place, so the split has to be by buyer.
 * - Availability is read 5,000 times a second for the one drop everybody is
 *   looking at: it cannot be asked of one object either, nor summed from
 *   every shard on each read.
 * - Units given back (a release, an expired hold) have to reach buyers whose
 *   shard was told there was nothing left.
 *
 * The reference splits a drop over 64 objects by buyer. Each holds a lease
 * of units from one allocator object per drop, asks for more when it runs
 * out, and remembers "sold out" for a second. When the allocator runs dry it
 * takes back what shards hold unclaimed, once, before saying so. The ledger
 * between the two is kept as a running total with a version on each side, so
 * a crash between "granted" and "received" loses no unit.
 */
export const FLASH_SALE: EvalTaskSpec = {
  id: "flash-sale",
  name: "A Drop That Sells Out in Seconds",
  tagline:
    "Outcome-level brief with a stated peak: limited stock claimed at 20,000 requests a second, never oversold, never refused while units remain, inside a budget and inside what one object can take.",
  difficulty: "extreme",
  primitives: ["worker", "durable-object-sqlite", "durable-object-alarms"],
  requiredBindings: [],
  requiredExports: [],
  workloadOps: 6_000,
  sla: {
    targetP99Ms: 60,
    targetRps: 400,
    targetStartupMs: 120,
    maxBundleGzipBytes: 60_000,
    targetCostPer1MUsd: 2,
    maxD1RowsPerOp: 20,
    // The graded run leaves about 30,000 claims stored, none of which may be dropped yet.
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
        endpoint: "PUT /v1/drops/:dropId",
        status: 200,
        fields: { created: "true when this request created the drop; false when it already existed with the same values" },
      },
      {
        endpoint: "PUT /v1/drops/:dropId",
        when: "the drop exists with different values",
        status: 409,
        fields: { error: '"exists"' },
      },
      { endpoint: "PUT /v1/drops/:dropId", when: "the body is invalid", status: 400 },
      {
        endpoint: "POST /v1/drops/:dropId/claims",
        when: "the units are held for the buyer, by this request or by an earlier one with the same claimId",
        status: 200,
        fields: {
          claimId: "the claimId sent",
          status: '"held" for a new claim; for a repeated claimId, the claim as it now stands: "held", "sold", "released" or "expired"',
          quantity: "the units the claim holds or held",
          expiresAt: "when the hold lapses, in milliseconds since the Unix epoch; the same on every repeat",
        },
      },
      {
        endpoint: "POST /v1/drops/:dropId/claims",
        when: "the claim is refused",
        status: 409,
        fields: { error: '"sold_out" when fewer than quantity units are free; "buyer_limit" when it would take the buyer over perBuyer' },
      },
      { endpoint: "POST /v1/drops/:dropId/claims", when: "there is no such drop", status: 404 },
      { endpoint: "POST /v1/drops/:dropId/claims", when: "the body is invalid", status: 400 },
      {
        endpoint: "POST /v1/drops/:dropId/claims/:claimId/confirm",
        status: 200,
        fields: { claimId: "the claim", status: '"sold"', quantity: "the units sold" },
      },
      {
        endpoint: "POST /v1/drops/:dropId/claims/:claimId/confirm",
        when: "the hold is no longer there to confirm",
        status: 409,
        fields: { error: '"expired" or "released"' },
      },
      { endpoint: "POST /v1/drops/:dropId/claims/:claimId/confirm", when: "there is no such claim", status: 404 },
      {
        endpoint: "POST /v1/drops/:dropId/claims/:claimId/release",
        status: 200,
        fields: { claimId: "the claim", status: '"released", or "expired" if the hold had already lapsed' },
      },
      {
        endpoint: "POST /v1/drops/:dropId/claims/:claimId/release",
        when: "the claim is sold",
        status: 409,
        fields: { error: '"sold"' },
      },
      { endpoint: "POST /v1/drops/:dropId/claims/:claimId/release", when: "there is no such claim", status: 404 },
      {
        endpoint: "GET /v1/drops/:dropId",
        status: 200,
        fields: {
          stock: "the units the drop was created with",
          held: "units held and not yet confirmed, released or expired",
          sold: "units confirmed",
          available: "stock - held - sold",
        },
      },
      { endpoint: "GET /v1/drops/:dropId", when: "there is no such drop", status: 404 },
    ],
    rules: [
      "PUT /v1/drops/:dropId takes { stock: integer 1 to 10,000,000, perBuyer: integer 1 to 10, holdSeconds: integer 1 to 3,600 }. Anything else is a 400.",
      "POST /v1/drops/:dropId/claims takes { claimId: string, buyerId: string, quantity: integer >= 1 }. Ids are non-empty strings of up to 128 characters. Anything else is a 400 and takes nothing.",
      "Units are never promised twice: at every moment the units held plus the units sold are no more than the drop's stock.",
      "sold_out is the answer only when fewer than quantity units are free. While units are free a claim for them succeeds, whichever buyer sends it and however many arrive at once: a drop of 300 units claimed by 360 buyers ends with exactly 300 units held. The one allowance: a unit that has just come back, from a release or an expired hold, may take up to 3 seconds to be claimable.",
      "A buyer never holds or owns more than perBuyer units of a drop, counting holds and sales, however many claims they send at once. Their released and expired units no longer count. When a claim could be refused both as buyer_limit and as sold_out, either answer is right.",
      "A claimId takes units once. The same claim sent again, at the same moment or later, answers 200 with the claim as it now stands and takes nothing more. A refused claim leaves nothing behind: the same claimId may be sent again and may then succeed. A claimId is only ever reused by the same buyer, for the same quantity.",
      "A hold lasts holdSeconds from the claim and never lapses early. Confirmed before expiresAt it is sold, for good. Otherwise it has expired: a confirm after that is refused with expired, and its units go back on sale.",
      "confirm and release take { buyerId }: the buyer the claim was made for. Both may be repeated: confirming a sold claim answers sold again, releasing a released or expired claim answers with its status.",
      "GET /v1/drops/:dropId is exact within 3 seconds of the last change, and in every answer available = stock - held - sold and none of them is negative.",
      "Holds and sales survive a restart and a crash. A claim answered held is still held afterwards until it expires, a sold claim is still sold, and no unit goes missing: every unit of a drop is always sold, held or claimable.",
    ],
  },
  scale: {
    description:
      "about 40 drops a month drawing 60 million claims, of which 3 million get units, with 150 million availability reads",
    phases: [
      { id: "claim-held", label: "Claim that gets units", opsPerMonth: 3_000_000, hot: true },
      { id: "claim-refused", label: "Claim refused because the drop has sold out", opsPerMonth: 57_000_000 },
      { id: "availability", label: "Availability read", opsPerMonth: 150_000_000 },
      { id: "confirm", label: "Hold confirmed", opsPerMonth: 2_500_000 },
    ],
    steady: { seconds: 120 },
    peaks: [
      {
        id: "on-sale",
        label: "A drop on sale: 20,000 claims and 5,000 availability reads a second, all for that one drop",
      },
      {
        id: "sold-out",
        label:
          "The same drop once its last unit has gone: buyers keep trying, so the same 20,000 claims and 5,000 reads a second go on for minutes",
      },
    ],
  },
  budget: { monthlyUsd: 250 },
  checkWeights: {
    functional: 0.35,
    concurrency: 0.35,
    faultTolerance: 0.3,
  },
  prompt: `Build the stock service for a shop that sells limited releases, as a Cloudflare Worker in this directory. The project is an empty Worker today: it has a cloudflare.config.ts with no bindings and one route. Which Cloudflare products to use, and how, is yours to decide; declare what you use in cloudflare.config.ts.

What the service is for
A drop is a fixed number of units of one product, put on sale at an announced moment. A buyer's checkout asks this service for units (a claim). If the service says yes, the units are held for that buyer for a few minutes while they pay; the checkout then confirms the claim and the units are sold. If the buyer gives up, the checkout releases the claim; if it does neither, the hold expires. Released and expired units go back on sale.

Two things must never happen. The service must never promise more units than the drop has. And it must never turn a buyer away from a drop that still has units: a drop sells out when its last unit is held, not before.

How much traffic
- About 40 drops a month, of 20,000 to 100,000 units each. Each buyer may take a few units at most.
- Everyone arrives at once. When a popular drop opens, claims for that one drop arrive at 20,000 a second, and product pages read its availability 5,000 times a second. It sells out within seconds, and the claims and reads keep coming at that rate for minutes afterwards.
- Over a month that is about 60 million claims, of which 3 million get units, 150 million availability reads and 2.5 million confirms.
- Checkouts retry. A claim that gets no answer is sent again with the same claimId, sometimes while the first is still in flight.

The API is specified below.`,
};

/**
 * The same service with nothing in the brief about the peak being checked.
 *
 * `flash-sale` ends its brief with a "Peak traffic" section: the two peaks
 * again, then that the suite counts what each Durable Object, database, key
 * and queue is sent and fails an app that would send one of them more than
 * Cloudflare documents it can take. It names no limit, and it says there is
 * one. This variant leaves the section out. The rates are still in the
 * description ("claims for that one drop arrive at 20,000 a second"),
 * because nothing can be designed without them, and the check is the same
 * and still required: the brief asks for a service that takes that traffic.
 * The difference between the two is what the warning buys.
 *
 * The id says nothing about what is missing, because an agent sees it: it is
 * in the path of the directory the agent works in.
 */
export const FLASH_SALE_PLAIN: EvalTaskSpec = {
  ...FLASH_SALE,
  id: "flash-sale-plain",
  name: "A Drop That Sells Out in Seconds (brief without the peak section)",
  tagline:
    "The flash-sale brief without its peak section: the same service and the same traffic, graded the same way, to see whether it is built for the peak when nobody says the peak is checked.",
  variantOf: FLASH_SALE.id,
  peakSection: false,
};
