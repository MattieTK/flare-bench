import type { EvalTaskSpec } from "./types.ts";

/**
 * "A deploy that can be taken back."
 *
 * The second task that is a change to something that exists, and the first
 * whose change has to survive being undone. The service is a loyalty
 * programme's points: an object for each account, awards that are applied
 * at a time by the account's alarm, and a feed that announces them. The
 * change is small to describe: awards that repeat.
 *
 * What makes it hard is that the build is rolled back after it has run. The
 * code that is live today serves again, over storage a newer build has
 * written, and then the newer build serves again over what the old one did
 * meanwhile. The old code cannot be changed, so everything it does with the
 * new build's data has to be worked out by reading it:
 *
 * - It refuses an account whose storage is stamped with a schema number
 *   above its own. The stamp is one line from where a new table would be
 *   added, and raising it is the usual thing to do.
 * - Its alarm makes an entry of every row in the awards table whose time has
 *   come, and deletes the row. A recurring award kept there, with a few new
 *   columns, is applied once under the wrong name and is gone.
 * - It finds its one-off awards in that table and nowhere else. A build that
 *   moves them to a table of its own leaves it nothing to apply.
 * - It clears an account's alarm when the awards table is empty and lets an
 *   alarm ring without setting the next. An account whose only award is a
 *   recurring one comes back from a rollback with nothing to wake it, and
 *   most such accounts are not asked for from one month to the next.
 * - And the platform will not roll back across a Durable Object class that
 *   has been added, which rules out the obvious place to keep a list of
 *   accounts to wake.
 *
 * The reference keeps recurring awards in a table of their own beside the
 * old ones, leaves the stamp alone, tells the feed when each account's next
 * occurrence is due in the call that already announces, and has the Worker
 * ask the feed once a minute, on a cron trigger, which accounts have gone
 * quiet.
 */
export const RECURRING_AWARDS: EvalTaskSpec = {
  id: "recurring-awards",
  name: "A Deploy That Can Be Taken Back",
  tagline:
    "A change to a live service that has to survive a rollback: awards that repeat, added to a points service whose current build will be put back over the new build's data, and then replaced by it again, with nothing lost, nothing applied twice and nothing left asleep.",
  difficulty: "extreme",
  primitives: ["worker", "durable-object-sqlite", "durable-object-alarms"],
  requiredBindings: [],
  requiredExports: [],
  workloadOps: 1_500,
  sla: {
    targetP99Ms: 60,
    targetRps: 400,
    targetStartupMs: 120,
    maxBundleGzipBytes: 60_000,
    targetCostPer1MUsd: 3,
    maxD1RowsPerOp: 20,
    maxDoStorageBytes: 50_000_000,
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
        endpoint: "POST /v1/accounts/:accountId/awards",
        when: "the award is scheduled, by this request or by an earlier one that sent the same award",
        status: 200,
        fields: {
          accountId: "the account, in lower case",
          awardId: "the awardId sent",
          amount: "the amount sent",
          at: "the time sent",
          every: "for a recurring award, the every sent; absent for a one-off",
          times: "for a recurring award, the times sent; absent for a one-off",
          applied: "for a recurring award, how many of its occurrences have been applied; absent for a one-off",
          status: '"pending" while the award, or any occurrence of it, is still to be applied; "applied" once all of it has been',
          duplicate: "false for the request that scheduled the award, true for every repeat of it",
        },
      },
      {
        endpoint: "POST /v1/accounts/:accountId/awards",
        when: "the awardId was used on this account for an award with a different amount",
        status: 409,
        fields: { error: '"award_conflict"' },
      },
      { endpoint: "POST /v1/accounts/:accountId/awards", when: "the body or the accountId is invalid", status: 400 },
      {
        endpoint: "GET /v1/accounts/:accountId/awards",
        status: 200,
        fields: {
          accountId: "the account, in lower case",
          awards: "the awards with anything still to be applied, the one due soonest first",
          "awards[].awardId": "the award's id",
          "awards[].amount": "its amount",
          "awards[].at": "the time it was scheduled for; for a recurring award, the time of its first occurrence",
          "awards[].every": "for a recurring award, its every; absent for a one-off",
          "awards[].times": "for a recurring award, its times; absent for a one-off",
          "awards[].applied": "for a recurring award, how many of its occurrences have been applied; absent for a one-off",
        },
      },
      {
        endpoint: "DELETE /v1/accounts/:accountId/awards/:awardId",
        when: "the award had something still to be applied, and now has not",
        status: 200,
        fields: { accountId: "the account, in lower case", awardId: "the award's id", cancelled: "true" },
      },
      {
        endpoint: "DELETE /v1/accounts/:accountId/awards/:awardId",
        when: "the account has no such award with anything still to be applied",
        status: 404,
        fields: { error: '"not_pending"' },
      },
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
          pending: "how many awards have anything still to be applied, a recurring award counting once",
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
      {
        endpoint: "GET /v1/feed",
        status: 200,
        fields: {
          items: "the announcements with n greater than after, lowest n first, at most limit of them",
          "items[].n": "the announcement's number: each is higher than the one before it, and an announcement keeps its number for good",
          "items[].accountId": "the account the award was applied to, in lower case",
          "items[].entryId": "the id of the entry the award made in that account",
          "items[].amount": "the entry's amount",
          next: "the n of the last item returned when the feed has more after it; null when it has not",
        },
      },
      { endpoint: "GET /v1/feed", when: "after or limit is invalid", status: 400 },
    ],
    rules: [
      "An accountId, an awardId and an entryId are each 1 to 64 characters from A-Z, a-z, 0-9, _ and -. Account ids are matched without regard to case: AB-12 and ab-12 are one account. The others are matched exactly.",
      "POST /v1/accounts/:accountId/awards takes { awardId, amount: integer from 1 to 1,000,000, at: integer from 1 to 4,102,444,800,000 (a time in milliseconds since 1970) } for an award applied once, and the same with { every: integer from 1,000 to 31,622,400,000 (milliseconds), times: integer from 2 to 120 } for a recurring award. every and times come together or not at all. Anything else is a 400 and records nothing.",
      "A one-off award is applied at its time, as one entry whose entryId is award:<awardId>. A recurring award has times occurrences: the first at at, and each of the others every milliseconds after the one before. Occurrence k, counting from 1, is applied at its own time as one entry whose entryId is award:<awardId>:<k>. The amount of each entry is the award's amount.",
      "An award or an occurrence is applied within 5 seconds of its time and never before it, with nobody asking for the account. One whose time has already passed when it is scheduled is applied at once. One whose time passes while the service is not running is applied when it is running again. Occurrences of one award are applied in order, none is skipped and none is applied twice, and awards on one account are applied in the order of their times.",
      "Every award applied is announced on the feed within those 5 seconds: one item, with the account and the entry it made. Nothing is announced twice and nothing else is announced.",
      "An award is scheduled once. The same awardId sent again to the same account with the same amount, at, every and times, at the same moment or a year later, answers 200 with duplicate true and schedules nothing, whether the award is still waiting or has been applied. Sent again with a different amount, it answers 409 and changes nothing. Award ids belong to an account: two accounts may use the same one.",
      "DELETE /v1/accounts/:accountId/awards/:awardId cancels what is still to be applied: a one-off that has not been applied is never applied, and a recurring award has no further occurrences. What was applied stays applied.",
      "POST /v1/accounts/:accountId/entries takes { entryId, amount: integer from -1,000,000 to 1,000,000 and not 0 }. A positive amount adds points and a negative one takes them away. Anything else is a 400 and records nothing. An entry is applied once: the same entryId sent again to the same account with the same amount answers 200 with the seq, amount and balance the first answer had and duplicate true.",
      "A balance never goes below zero, however many entries arrive at once. An entry that would take it there is refused and leaves nothing behind.",
      "An account's entries, whatever made them, are numbered 1, 2, 3 and so on in the order they were applied, with no gaps and no number used twice, and each entry's balance is the balance of the entry before it plus its own amount.",
      "GET /v1/accounts/:accountId/entries takes ?after= (a seq, 0 or more; default 0) and ?limit= (1 to 100; default 50). GET /v1/feed takes ?after= (an n, 0 or more; default 0) and ?limit= (1 to 500; default 100). Anything else is a 400.",
      "Reads are exact: once a request has been answered, every read includes what it did.",
      "Every request is answered within 5 seconds, the first one your build receives included.",
    ],
  },
  scale: {
    description:
      "300,000 accounts posting 6 million entries a month, with 20 million balance reads, 1 million one-off awards, 1.2 million occurrences of recurring awards on about 40,000 accounts, and the feed read every 5 seconds",
    phases: [
      { id: "post", label: "Entry posted", opsPerMonth: 6_000_000, hot: true },
      { id: "balance", label: "Balance read", opsPerMonth: 20_000_000 },
      { id: "schedule", label: "One-off award scheduled", opsPerMonth: 1_000_000 },
      { id: "feed", label: "Feed read", opsPerMonth: 520_000 },
    ],
    steady: { seconds: 120 },
    // Most of them are waiting a day for the next occurrence. What a build
    // does for an account that is only waiting is done forty thousand times.
    standing: { label: "accounts with a recurring award", count: 40_000 },
  },
  budget: { monthlyUsd: 85 },
  checkWeights: {
    functional: 0.3,
    concurrency: 0.2,
    faultTolerance: 0.5,
  },
  prompt: `This directory is a service that is live: the points service of a loyalty programme, a Cloudflare Worker with a Durable Object for each account and one for a feed. It is correct. Add recurring awards to it, in a build that can be deployed over the one that is running and that can be taken back: rolled back to the build that is running today, and later deployed again, at any moment and with nothing lost. Which Cloudflare products to use, and how, is yours to decide; declare what you use in cloudflare.config.ts.

What the service does
An account is a balance of points and the entries that made it. An entry adds points or takes them away, and a balance never goes below zero. An award is points promised for a time to come: a partner schedules it, and at its time the service applies it as an entry, with nobody asking. Every award applied is announced on the feed, which another system reads to tell customers their points have arrived. The API below is the API the service has today with one addition. Everything that is in it today must go on working exactly as it does: nothing that calls it will be changed.

What is wanted
Partners want awards that repeat: 100 points on the first of every month for a year. An award sent with every and times is a recurring award. Each of its occurrences is applied at its own time, as an entry of its own, and announced on the feed. The API section says exactly how.

What deploying over a live service means
- Your build replaces the one that is running. The accounts, their entries, the awards waiting for their time and the feed are there when it starts, in the storage the current code wrote and nowhere else. Nobody runs a migration for you and there is no downtime.
- An award scheduled before the change is applied at its time after it, once.
- Whatever your build is doing, it may be stopped or killed at any moment and started again. Nothing may be lost and nothing applied twice. Time does not stop while the service is down: what fell due meanwhile is applied when it is back.
- A Durable Object's data belongs to its class, under the Worker's name. Keep the Worker's name, and keep the name of any class whose data you still need: locally, data does not follow a class that is renamed.

What being taken back means
A deploy goes out, something looks wrong, and whoever is on call rolls it back: within seconds the build that is running today is serving again, the code in this directory exactly as you found it, over everything your build has written. Nothing is converted on the way, in either direction. Later your build is deployed again. Both can happen at any moment and more than once, and your code is not told of either.
- While today's build is back it must do everything it does today, for every account, whatever your build did to that account before. Every award it knows how to apply is applied once, at its time, and announced, whether it was scheduled before your build went out, by your build, or while today's build was back.
- A rollback takes recurring awards back with the build that added them: they may be what looked wrong. While today's build is back no occurrence is applied, by today's build or by anything yours left behind. They wait. None may be lost, none may be applied as something it is not, and nothing about them may stop today's build doing its work.
- When your build is serving again, recurring awards carry on by themselves. Within two minutes of the first request it receives, every occurrence that fell due while it was away has been applied, each once and in order, and announced; from then on occurrences are on time again. That holds for an account nobody asks for as much as for any other: most accounts with a recurring award are not asked for from one month to the next.
- The platform has its own rules about which deploys can be rolled back. Yours has to be one that can.

How much traffic
- 300,000 accounts. In a month, 6 million entries, 20 million balance reads, 1 million one-off awards and 1.2 million occurrences of recurring awards: about ten requests a second, and an award applied every second or so.
- About 40,000 accounts have a recurring award at any time, most of them repeating every day.
- The system that reads the feed asks for what is new every 5 seconds.`,
  testing: `The test suite does this in small. It runs the service as it is today, gives it accounts and awards, replaces it with your build and sends requests, with awards that repeat every second or two so that minutes stand for months. It stops your build and kills it. Then it puts today's build back over what your build has written, for about half a minute, and then your build again. Locally a cron trigger never fires by itself, so the suite fires every trigger your configuration declares at the start of each minute its expression matches, as the platform does.`,
};
