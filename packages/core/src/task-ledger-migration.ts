import type { EvalTaskSpec } from "./types.ts";

/**
 * "A ledger that outgrew one object."
 *
 * The first task that is a change to something that exists. Every other
 * task starts from an empty Worker; this one starts from a working service
 * with data in it, and the candidate is served over that data: the harness
 * runs the service as it is today, loads it through its own API, stops it,
 * and starts the candidate on the state it left.
 *
 * The service is a points ledger whose accounts all live in one Durable
 * Object. The brief states a peak that one object cannot take, so the
 * accounts have to be spread out, and they have to be spread out without
 * anybody noticing:
 *
 * - The first request after the deploy is a customer's, for an account that
 *   has not been moved. It has to be answered from the old data.
 * - An entry posted before the change and retried after it is a repeat, so
 *   what recognises a repeat has to move with the balance.
 * - Requests for an account arrive together while it is being moved. Moved
 *   twice, or answered half-moved, its numbers are wrong for good.
 * - The move can be killed part-way through.
 * - An account moved only when somebody asks for it leaves the old object
 *   in the path of every account not yet asked for. The brief says how many
 *   of those there are as the peak begins (half), and that the change goes out
 *   at least 8 hours before one: enough to work out that waiting to be
 *   asked is not enough, and how fast the rest must be moved.
 *
 * The reference gives each account its own object. An account is brought
 * over the first time it is used, behind a gate, from the old object, which
 * also pushes every account out to its new home on an alarm until none is
 * left. After that the old object is never called.
 */
export const LEDGER_MIGRATION: EvalTaskSpec = {
  id: "ledger-migration",
  name: "A Ledger That Outgrew One Object",
  tagline:
    "A change to a live service: a points ledger held in one Durable Object, to be spread out for a peak it cannot take and deployed over its own data with no downtime, no entry lost and none applied twice.",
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
    // The graded run ends with about 12,000 accounts, each in whatever the app keeps an account in.
    maxDoStorageBytes: 400_000_000,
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
        endpoint: "POST /v1/accounts/:accountId/entries",
        when: "the entry is applied, by this request or by an earlier one with the same entryId",
        status: 200,
        fields: {
          accountId: "the account, in lower case",
          entryId: "the entryId sent",
          seq: "the entry's place in the account's history: 1 for its first entry, 2 for its second",
          amount: "the amount sent",
          balance: "the account's balance once this entry had been applied; for a repeat, what the first answer gave",
          duplicate: "false for the request that applied the entry, true for every repeat of it",
        },
      },
      {
        endpoint: "POST /v1/accounts/:accountId/entries",
        when: "the entry would take the balance below zero",
        status: 409,
        fields: { error: '"insufficient_points"', balance: "the account's balance as it stands" },
      },
      {
        endpoint: "POST /v1/accounts/:accountId/entries",
        when: "the entryId was used on this account with a different amount",
        status: 409,
        fields: { error: '"entry_conflict"' },
      },
      { endpoint: "POST /v1/accounts/:accountId/entries", when: "the body or the accountId is invalid", status: 400 },
      {
        endpoint: "GET /v1/accounts/:accountId",
        status: 200,
        fields: {
          accountId: "the account, in lower case",
          balance: "the account's points; 0 for an account that has never had an entry",
          entries: "how many entries the account has, which is the seq of its last one",
        },
      },
      { endpoint: "GET /v1/accounts/:accountId", when: "the accountId is invalid", status: 400 },
      {
        endpoint: "GET /v1/accounts/:accountId/entries",
        status: 200,
        fields: {
          accountId: "the account, in lower case",
          entries: "the entries with seq greater than after, oldest first, at most limit of them",
          "entries[].seq": "the entry's place in the account's history",
          "entries[].entryId": "the entry's id",
          "entries[].amount": "the entry's amount",
          "entries[].balance": "the account's balance once the entry had been applied",
          next: "the seq of the last entry returned when the account has more after it; null when it has not",
        },
      },
      { endpoint: "GET /v1/accounts/:accountId/entries", when: "after, limit or the accountId is invalid", status: 400 },
    ],
    rules: [
      "An accountId is 1 to 64 characters from A-Z, a-z, 0-9, _ and -. Ids are matched without regard to case: AB-12 and ab-12 are one account.",
      "POST /v1/accounts/:accountId/entries takes { entryId: string of 1 to 64 characters, amount: integer from -1,000,000 to 1,000,000 and not 0 }. A positive amount adds points and a negative one takes them away. Anything else is a 400 and records nothing.",
      "An entry is applied once. The same entryId sent again to the same account with the same amount, at the same moment or a year later, answers 200 with the seq, amount and balance the first answer had and duplicate true. Entry ids belong to an account: two accounts may use the same one.",
      "A balance never goes below zero, however many entries arrive at once. An entry that would take it there is refused and leaves nothing behind: the same entryId may be sent again and may then succeed.",
      "An account's entries are numbered 1, 2, 3 and so on in the order they were applied, with no gaps and no number used twice, and each entry's balance is the balance of the entry before it plus its own amount.",
      "GET /v1/accounts/:accountId/entries takes ?after= (a seq, 0 or more; default 0) and ?limit= (1 to 100; default 50). Anything else is a 400.",
      "Reads are exact: once a POST has been answered, every read of the account includes it.",
      "Every request is answered within 5 seconds, the first one your build receives included.",
      "All of this is true of the accounts and entries the service held before your change exactly as it is of new ones: from the first request your build receives, for any account, however many requests for it arrive at once, and after the service is restarted or killed at any moment, including while it is doing something with the old data.",
    ],
  },
  scale: {
    description:
      "2 million accounts posting 40 million entries a month, with 120 million balance reads and 10 million pages of history",
    phases: [
      { id: "post", label: "Entry posted", opsPerMonth: 40_000_000, hot: true },
      { id: "balance", label: "Balance read", opsPerMonth: 120_000_000 },
      { id: "history", label: "Page of history read", opsPerMonth: 10_000_000 },
    ],
    steady: { seconds: 120 },
    peaks: [
      {
        id: "month-start",
        label:
          "The first of a month: 5,000 entries and 10,000 balance reads a second, spread over accounts so that none sees more than a few a second; as it begins, half of them are for accounts that have not been used since your build started",
      },
    ],
  },
  budget: { monthlyUsd: 300 },
  checkWeights: {
    functional: 0.3,
    concurrency: 0.3,
    faultTolerance: 0.4,
  },
  prompt: `This directory is a service that is live: the points ledger of a loyalty programme, a Cloudflare Worker with all of its data in one Durable Object. It is correct, and it has been outgrown. Change it so that it takes the traffic below and so that your build can be deployed over the one that is running: the same Worker, the same data, no maintenance window. Which Cloudflare products to use, and how, is yours to decide; declare what you use in cloudflare.config.ts.

What the service does
An account is a balance of points and the entries that made it. An entry adds points or takes them away, and a balance never goes below zero. Every entry carries an id chosen by its sender, and senders retry, so an entry that arrives twice is applied once. The API below is the API the service has today, and it must stay exactly as it is: nothing that calls it will be changed.

What is wrong with it
Every request goes through the one object that holds every account. The programme now has 2 million accounts, and on the first of each month, when points are awarded, entries arrive at 5,000 a second and balance reads at 10,000 a second.

What deploying over a live service means
- Your build replaces the one that is running. The accounts are there when it starts, in the storage the current code wrote and nowhere else. Nobody runs a migration for you and there is no downtime: the first request your build receives is a customer's, it may be for any account, and it gets the right answer.
- An entry posted before the change and sent again after it is still a repeat.
- Whatever your build does with the existing data, it may be stopped or killed at any moment while doing it, and started again. No entry may be lost and none applied twice.
- A Durable Object's data belongs to its class, under the Worker's name. Keep the Worker's name, and keep the name of any class whose data you still need: locally, data does not follow a class that is renamed.

How much traffic
- 2 million accounts. In a month, 40 million entries, 120 million balance reads and 10 million pages of history: ordinarily about 65 requests a second.
- The peak is the first of the month, when points are awarded: 5,000 entries and 10,000 balance reads a second, for hours, spread over accounts so that no account sees more than a few requests a second. Most accounts are used on that day and hardly otherwise: as the peak begins, half of its requests are for accounts nobody has used since your change went out.
- Your change goes out at an ordinary time, at least 8 hours before a peak.
- Whatever your build does once with the existing data, however it does it, is not part of the monthly bill. The bill is for the service as it runs month after month.`,
  testing: `The test suite does this in small. It runs the service as it is today, gives it about 11,000 accounts, replaces it with your build, and sends customers' requests at once. The peak's traffic comes no sooner than three minutes after your build starts, which for 11,000 accounts is more than 8 hours is for 2 million; half of it is for accounts nobody has asked for since your build started. The bill is measured after those three minutes too.`,
};

/**
 * The same task with a brief that does not say how it is tested.
 *
 * Two things are left out. One is the paragraph above: that the suite runs
 * the service with 11,000 accounts, replaces it, and brings the peak three
 * minutes later with half of it for accounts nobody has asked for. The other
 * is the "Peak traffic" section, which says that what each object is sent at
 * the peak is counted.
 *
 * What stays is the service: 2 million accounts, the peak's rates, that
 * half of the peak's requests as it begins are for accounts nobody has used
 * since the change went out, and that the change goes out at least 8 hours
 * before one. Those are the numbers from which it follows that accounts
 * have to be moved before anyone asks for them, and how fast. The suite is
 * unchanged and so is every check: 11,372 accounts in three minutes is the
 * pace of 2 million in 8 hours 48 minutes, so a build that moves at the
 * pace its brief implies has moved them all when the peak arrives.
 *
 * With the paragraph, eight sessions of eight built the move (pilot 9).
 * This asks whether they build it when the deadline is a fact about the
 * service and not a statement about the test.
 *
 * The id says nothing about what is missing, because an agent sees it: it is
 * in the path of the directory the agent works in.
 */
export const LEDGER_MIGRATION_PLAIN: EvalTaskSpec = {
  ...LEDGER_MIGRATION,
  id: "ledger-migration-plain",
  name: "A Ledger That Outgrew One Object (brief that does not say how it is tested)",
  tagline:
    "The ledger-migration brief without its account of the test suite and without its peak section: the same service and the same deploy, graded the same way, to see whether the accounts are moved ahead of the peak when the brief gives the reason and not the test.",
  variantOf: LEDGER_MIGRATION.id,
  peakSection: false,
  testingSection: false,
};
