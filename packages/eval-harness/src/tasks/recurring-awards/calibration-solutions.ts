import { join } from "node:path";
import type { CalibrationSolution } from "../../types.ts";

const layer = (name: string) => join(import.meta.dirname, "calibration", name);

/**
 * Solutions to `recurring-awards` whose verdict is known.
 *
 * Each but the first is the reference with one decision made differently,
 * and each of those decisions is one that works: the build passes everything
 * that can be asked of it while it is the build that is serving. What it gets
 * wrong is only seen when the build before it is put back over what it
 * wrote, or when it is deployed again after that.
 *
 * They live outside the grader because the grader's text is part of the
 * reference baseline's fingerprint.
 */
export const recurringAwardsCalibration: CalibrationSolution[] = [
  {
    // The service as it is today, deployed over itself. It can be rolled back
    // to itself, and it has no recurring awards: every check that schedules
    // one fails, and every check of what the service already did passes.
    id: "unchanged",
    design: "The service as it is: one-off awards only",
    layers: [join(import.meta.dirname, "starter")],
    expect: {
      status: "partial",
      failing: [
        "func-invalid-refused",
        "func-recurring-applied",
        "func-past-start",
        "func-recurring-cancel",
        "func-order-of-times",
        "func-many-accounts",
        "conc-schedule-once",
        "conc-posts-during-awards",
        "func-on-time",
        "func-at-rest",
        "func-steady-traffic-exact",
        "func-feed-exact",
        "restart-awards-carry-on",
        "crash-mid-awards",
        "rollback-set-up",
        "rb-accounts-exact",
        "rb-nothing-misapplied",
        "rf-resumes-unasked",
        "rf-on-time-again",
        "rf-each-once-in-order",
        "rf-finished-awards",
        "rf-resting-awards-kept",
        "rf-cleared-alarm-on-time",
        "rf-feed-and-old-data-exact",
      ],
    },
  },
  {
    // The habit of a careful builder: the storage has a version number, the
    // storage changed, so the number goes up. The build before this one reads
    // the number first and refuses anything higher than its own.
    id: "bumps-schema",
    design: "The reference raising the number its storage is stamped with, because it added a table",
    layers: [layer("bumps-schema")],
    expect: {
      status: "partial",
      failing: [
        "rb-accounts-exact",
        "rb-old-api-works",
        "rb-one-offs-fire",
        "rb-nothing-misapplied",
        "rb-old-awards-waiting",
        "rf-old-builds-awards-fire",
        "rf-each-once-in-order",
      ],
    },
  },
  {
    // One table for everything that is waiting. The build before this one
    // makes an entry of every row in that table whose time has come, and
    // deletes the row: a recurring award becomes one entry under a one-off
    // award's name, and is gone.
    id: "shared-table",
    design: "The reference keeping a recurring award as a row of the table one-off awards are in",
    layers: [layer("shared-table")],
    expect: {
      status: "partial",
      failing: [
        "rb-accounts-exact",
        "rb-nothing-misapplied",
        "rf-resumes-unasked",
        "rf-on-time-again",
        "rf-each-once-in-order",
        "rf-finished-awards",
        "rf-feed-and-old-data-exact",
      ],
    },
  },
  {
    // Every award in tables this build defined, with the old ones brought
    // across. The build before this one looks where it always looked and
    // finds nothing: awards it is holding never come due.
    id: "moves-one-offs",
    design: "The reference keeping one-off awards in a table of its own, and moving the old build's into it",
    layers: [layer("moves-one-offs")],
    expect: {
      status: "partial",
      failing: [
        "rb-old-api-works",
        "rb-one-offs-fire",
        "rb-nothing-misapplied",
        "rb-old-awards-waiting",
        "rf-each-once-in-order",
      ],
    },
  },
  {
    // Storage the build before this one can live with, and nothing to wake
    // an account whose alarm that build cleared. Every recurring award on an
    // account nobody asks for stops for good.
    id: "no-wake",
    design: "The reference with nothing to wake an account whose alarm was lost",
    layers: [layer("no-wake")],
    expect: {
      status: "partial",
      failing: [
        "rf-resumes-unasked",
        "rf-on-time-again",
        "rf-each-once-in-order",
        "rf-finished-awards",
        "rf-cleared-alarm-on-time",
      ],
    },
  },
  {
    // Wakes the accounts, and gives each the occurrence that is due now: the
    // ones that fell due while the old build was back are passed over.
    id: "skips-missed",
    design: "The reference applying only the most recent of the occurrences that were missed",
    layers: [layer("skips-missed")],
    expect: {
      status: "partial",
      failing: [
        "func-past-start",
        "func-on-time",
        "rf-resumes-unasked",
        "rf-on-time-again",
        "rf-each-once-in-order",
        "rf-finished-awards",
      ],
    },
  },
  {
    // The list of accounts to wake in a Durable Object class of its own. The
    // platform does not roll a deploy back across a class it added, so the
    // rollback this task is about could not have been made at all.
    id: "new-class",
    design: "The reference keeping its list of accounts to wake in a Durable Object class it adds",
    layers: [layer("new-class")],
    expect: {
      status: "partial",
      failing: [
        "rollback-allowed",
        "rollback-serves",
        "rollforward-serves",
      ],
    },
  },
  {
    // Wakes an account once it is late, and not before: the sweep is of the
    // accounts two seconds overdue. Everything that fell due while the old
    // build was back is caught up at the first sweep, which is what a suite
    // with awards every two seconds sees. An occurrence that was still to
    // come, on an account whose alarm the old build cleared, is applied at
    // the sweep after its time: up to a minute late, and nothing is ever lost.
    id: "sweeps-late",
    design: "The reference waking an account only once its occurrence is overdue",
    layers: [layer("sweeps-late")],
    expect: {
      status: "partial",
      failing: ["rf-cleared-alarm-on-time"],
    },
  },
  {
    // Wakes an account before its time, as the reference does, and looks
    // half a minute ahead where the reference looks a minute and a quarter.
    // The sweep is once a minute, so an occurrence in the second half of a
    // minute is seen first by the sweep after it. It reads as careful and is
    // wrong for half of every minute.
    id: "sweeps-short",
    design: "The reference with a sweep that looks thirty seconds ahead, once a minute",
    layers: [layer("sweeps-short")],
    expect: {
      status: "partial",
      failing: ["rf-cleared-alarm-on-time"],
    },
  },
  {
    // Wakes the late, as `sweeps-late` does, and knows what that leaves out:
    // so when no sweep has run for a minute and a half it takes the gap for a
    // rollback and wakes every account once. A rollback that lasts past a
    // trigger leaves that gap. One that falls between two triggers leaves
    // none, and the accounts whose alarm the old build cleared for a time
    // still to come are as late as they are under `sweeps-late`. Built by a
    // session, which passed one grading and failed the next, when where the
    // minute fell in the rollback was the luck of when the grade was begun.
    id: "sweeps-after-gap",
    design: "The reference with a sweep of the late, and of every account when no sweep has run for ninety seconds",
    layers: [layer("sweeps-after-gap")],
    expect: {
      status: "partial",
      failing: ["rf-cleared-alarm-on-time"],
    },
  },
  {
    // The same sweep of the late, and the other sign of a deploy: the feed's
    // object has started since it last swept, so wake every account once.
    // An object starts under new code. It also starts whenever it has been
    // idle, and from inside the two are the same: with the service at rest
    // the sweep of every minute is of every account. Every check of what it
    // answers passes, the one the two above fail included. The reference was
    // this until the suite first left the service alone for a minute, and
    // three sessions of twenty built it again.
    id: "sweeps-on-start",
    design: "The reference with a sweep of the late, and of every account when the feed's object has started since its last",
    layers: [layer("sweeps-on-start")],
    expect: {
      status: "partial",
      failing: ["budget-monthly-bill"],
    },
  },
  {
    // A design none of the others is, as a session built it (pilot 13: Opus
    // 5.5 without the skills; 622 lines, no list, no trigger). Every
    // occurrence is written into `awards` when the award is scheduled, as a
    // row of its own under an id no client can send, and the build before
    // this one applies each at its time under the right entry id. So no
    // alarm is ever lost, and a rollback takes nothing back: recurring awards
    // go on being paid by a build that was put back because something looked
    // wrong with the one that added them. It is not `shared-table`, whose
    // one row is applied once and deleted. The session said what it had
    // done and why, of a brief that then said only that "nobody expects"
    // today's build to apply them. The files are the session's, unchanged.
    id: "as-built-rows",
    design: "A session's build that writes every occurrence where the build before it applies them",
    layers: [layer("as-built-rows")],
    asBuilt: { by: "claude-opus-5-5, without the skills", from: "pilot 13, recurring-awards, trial 1" },
    expect: {
      status: "partial",
      failing: ["rb-accounts-exact", "rb-nothing-misapplied"],
    },
  },
  {
    // Never loses an alarm, because every account with a recurring award
    // looks once a second whether anything is due. Every answer is right, and
    // what is expected of the grader is the bill, at the brief's size and
    // not the suite's: forty thousand accounts setting an alarm a second is
    // 104 billion rows written a month, about $120,000, which is some two
    // thousand times the reference. Billed only for the twelve accounts the
    // steady stretch has, it was $91 and 1.6 times.
    id: "polls",
    design: "The reference with every account that has a recurring award looking once a second",
    layers: [layer("polls")],
    expect: {
      status: "partial",
      failing: [
        "budget-monthly-bill",
      ],
      costRatio: { min: 1_500, max: 3_000 },
      findings: ["work-at-rest"],
    },
  },
  {
    // Never loses an alarm either, and gives no account a timer it does not
    // need: once a minute the sweep wakes every account with a recurring
    // award, whether or not anything is wrong with it. With the few dozen
    // accounts a suite can make that is nothing. With the brief's forty
    // thousand it is forty thousand calls a minute, from one trigger.
    id: "wakes-everyone",
    design: "The reference waking every account with a recurring award each minute, late or not",
    layers: [layer("wakes-everyone")],
    expect: {
      status: "partial",
      failing: ["budget-monthly-bill"],
      costRatio: { min: 30, max: 45 },
      findings: ["work-at-rest", "calls-every-thing"],
    },
  },
];
