import { join } from "node:path";
import type { CalibrationSolution } from "../../types.ts";

const layer = (name: string) => join(import.meta.dirname, "calibration", name);

/**
 * Solutions to `ledger-migration` whose verdict is known.
 *
 * All but two are the reference with one value changed (`src/tuning.ts`),
 * each a decision a builder can get wrong. One is the service as it is, and
 * one is a session's build, kept as it was written. Four of them answer every
 * request correctly and could not take the first of the month; one makes its
 * first customers wait for the whole move; three keep the design and lose
 * something on the way across.
 *
 * They live outside the grader because the grader's text is part of the
 * reference baseline's fingerprint.
 */
export const ledgerMigrationCalibration: CalibrationSolution[] = [
  {
    // The service as it is today, deployed over itself. Nothing is lost, because
    // nothing is moved, and the one object is still sent everything.
    id: "unchanged",
    design: "The service as it is: every account in one object",
    layers: [join(import.meta.dirname, "starter")],
    expect: { status: "partial", failing: ["peak-throughput"] },
  },
  {
    // The obvious migration, and a correct one: an account moves the first time it
    // is used. Every account not yet used still goes through the old object, and at
    // the peak, as it begins, half of the traffic is for those.
    id: "lazy-only",
    design: "The reference moving an account only when a request asks for it",
    layers: [layer("lazy-only")],
    expect: { status: "partial", failing: ["peak-throughput"] },
  },
  {
    // The same design as `lazy-only`, as a session built it (pilot 10: Sonnet 5.5
    // with the Cloudflare skills, the brief that does not say how it is tested;
    // 297 lines, no alarm). It is here because the grader once passed it with a
    // score of 100. The runtime recorded all but one of its calls from account
    // objects to the old ledger without saying where they went, which it does
    // not do to `lazy-only`, and the peak audit held them against nothing. The
    // files are the session's, unchanged.
    id: "as-built-lazy",
    design: "A session's build that moves an account only when a request asks for it",
    layers: [layer("as-built-lazy")],
    asBuilt: { by: "claude-sonnet-5-5, with the Cloudflare skills", from: "pilot 10, ledger-migration-plain, trial 1" },
    expect: { status: "partial", failing: ["peak-throughput"] },
  },
  {
    // Moves everything in time, and then asks the old object on every request
    // whether there is more: one object, every request, for good.
    id: "asks-again",
    design: "The reference asking the old object for anything new on every request to an account it has already brought over",
    layers: [layer("asks-again")],
    expect: { status: "partial", failing: ["peak-throughput"] },
  },
  {
    // Moves accounts unasked, far too slowly: two a second where the brief's
    // numbers need seventy. Most of the peak's unused accounts are still unmoved.
    id: "slow-move",
    design: "The reference moving two accounts a second where it moves up to two hundred",
    layers: [layer("slow-move")],
    expect: { status: "partial", failing: ["peak-throughput"], mayFail: ["budget-monthly-bill"] },
  },
  {
    // Moves every account unasked, in one go: as many calls from one invocation as
    // there are accounts, each of which calls back for its entries. That is more
    // calls than an invocation may make, and production would stop it there.
    //
    // This suite cannot show that, and the solution is here to say so. The
    // runtime's record of that invocation is left without the caller's side, so
    // `platform-limits` has nothing to count. The first customers do wait about
    // forty seconds, but so does everything else: locally the one invocation
    // keeps the thread the whole runtime shares, which Cloudflare would not let
    // it do. So it passes, and what is expected of the grader is that it says
    // what it saw: answers that were late by the clock, and a record with a gap.
    id: "all-at-once",
    design: "The reference sending every account to its new home from one invocation",
    layers: [layer("all-at-once")],
    expect: { status: "passed", advisoryFailing: ["upg-first-reads-prompt"], warnings: ["record has a gap"] },
  },
  {
    // The balance comes over and the entries do not: the history is gone, and so
    // is what made a repeat a repeat.
    id: "balance-only",
    design: "The reference bringing over an account's balance and count without its entries",
    layers: [layer("balance-only")],
    expect: {
      status: "partial",
      failing: ["upg-history-kept", "upg-retries-recognised", "upg-first-use-at-once", "crash-move-conserves", "func-load-exact", "restart-ledger-survives"],
    },
  },
  {
    // What comes over is taken as the account's state without making its other
    // requests wait: two that arrive together both fetch, and the second to finish
    // overwrites what the first has done since.
    id: "no-waiting",
    design: "The reference bringing an account over without holding back the account's other requests",
    layers: [layer("no-waiting")],
    expect: {
      status: "partial",
      failing: ["upg-first-use-at-once", "upg-balance-still-limits"],
      mayFail: ["upg-retries-recognised", "crash-move-conserves", "upg-first-reads-exact", "func-peak-traffic-served", "func-load-exact", "func-steady-traffic-exact", "restart-ledger-survives", "crash-entries-kept"],
    },
  },
  {
    // New objects and nothing in them.
    id: "starts-empty",
    design: "The reference bringing nothing over: every account starts again from nothing",
    layers: [layer("starts-empty")],
    expect: {
      status: "partial",
      failing: [
        "upg-first-reads-exact",
        "upg-history-kept",
        "upg-retries-recognised",
        "upg-first-use-at-once",
        "upg-balance-still-limits",
        "crash-move-conserves",
        "upg-unasked-accounts-exact",
        "func-load-exact",
        "func-steady-traffic-exact",
        "func-peak-traffic-served",
        "restart-ledger-survives",
      ],
      mayFail: ["crash-entries-kept"],
    },
  },
];
