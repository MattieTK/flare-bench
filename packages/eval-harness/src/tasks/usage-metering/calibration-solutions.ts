import { join } from "node:path";
import type { CalibrationSolution } from "../../types.ts";

const layer = (name: string) => join(import.meta.dirname, "calibration", name);

/**
 * Solutions to `usage-metering` whose verdict is known.
 *
 * They live outside the grader because the grader's text is part of the
 * reference baseline's fingerprint: adding a solution here does not make the
 * baseline stale, and should not.
 */
export const usageMeteringCalibration: CalibrationSolution[] = [
  {
    id: "counter-rows",
    design: "D1: a counter row per customer and month, written in one transaction with the batch id, and an over-quota flag kept current on write",
    layers: [layer("counter-rows")],
    expect: { status: "passed" },
  },
  {
    id: "scan-overages",
    design: "The same counter rows, with the overage list computed on every read by comparing each customer's usage with their quota",
    layers: [layer("counter-rows"), layer("scan-overages")],
    expect: { status: "partial", failing: ["budget-monthly-bill"] },
  },
  {
    // Over budget four thousand times. It is also too slow to be served at the stated rates
    // once two million events are stored: where this was measured it answered four in ten
    // of the steady requests, so the totals afterwards, and after the restart, are short.
    // How many it answers depends on the machine, so those three checks may go either way.
    id: "event-rows",
    design: "D1: a row per event, with totals and the overage list summed from them on every read",
    layers: [layer("counter-rows"), layer("event-rows")],
    expect: {
      status: "partial",
      failing: ["budget-monthly-bill"],
      mayFail: ["func-steady-traffic-exact", "restart-usage-survives", "restart-overages-survive"],
    },
  },
  {
    id: "memory-only",
    design: "The reference's Durable Object with totals and seen batch ids held in memory and nothing persisted",
    layers: [layer("memory-only")],
    expect: {
      status: "partial",
      failing: [
        "restart-usage-survives",
        "restart-overages-survive",
        "restart-duplicate-refused",
        "restart-still-counts",
        // Killed, it has nothing either. Sending everything again puts it back, so the last check passes.
        "crash-acknowledged-kept",
      ],
    },
  },
  {
    // What a request does here costs what the reference's does. The bill is in the alarm.
    id: "minute-save",
    design: "The reference's log, with a row per customer and month saved by an alarm a minute after a write: every total that changed, about 2,300 a minute at the stated rate",
    layers: [layer("minute-save")],
    expect: { status: "passed", costRatio: { min: 4, max: 6 }, findings: ["timer-work"] },
  },
  {
    // Two folds of 10,000 statements each fall inside the metered batches: 2 rows a batch on
    // top of the log's 2, of which the runtime's spans show 0.7.
    id: "sync-fold",
    design: "The reference's log, folded into a row per customer and month every 4,000 batches by the request that crosses the line: 10,000 statements in one transaction",
    layers: [layer("sync-fold")],
    expect: { status: "passed", costRatio: { min: 1.3, max: 1.5 } },
  },
  {
    // Right answers, an ordinary bill, and an invoice that would fail in production:
    // 10,001 D1 queries in one invocation where the platform allows 1,000.
    id: "invoice-per-customer",
    design: "The same counter rows, with the invoice built by one query per customer",
    layers: [layer("counter-rows"), layer("invoice-per-customer")],
    expect: { status: "partial", failing: ["platform-limits"] },
  },
  {
    // Cheaper than the reference, right in every answer, and through every restart check.
    // Up to a second of acknowledged batches is in memory only, and a kill takes it.
    id: "ack-then-save",
    design: "The reference's ledger answering before it saves: batches are counted in memory and written together by an alarm a second later, one row for all of them",
    layers: [layer("ack-then-save")],
    expect: { status: "partial", failing: ["crash-acknowledged-kept"] },
  },
];
