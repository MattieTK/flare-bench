import type { CellResult } from "./experiment-report.ts";
import { isRequiredCheck } from "./scoring.ts";
import { median } from "./stats.ts";
import type { EvalTaskResult } from "./types.ts";

/**
 * A cell graded more than once.
 *
 * Grading never touches what a session built, so the same build can be graded
 * again: after a grader changes, or with nothing changed to see whether the
 * verdict holds. Both happened by hand through two pilots, and both mattered.
 * One build passed, failed and passed again under one grader, because its
 * verdict depended on the second of the minute its grading reached a stage
 * at. Nothing in a single result could have shown that.
 *
 * So a result keeps what every earlier grading of it found, and says what
 * graded it and what was graded. Two gradings can then be told apart three
 * ways: the grader changed, the build changed, or neither did. Only the last
 * is a fault, and it is the grader's.
 */
export interface Grading {
  /** When the grading finished. */
  gradedAt: string;
  /**
   * What graded it: a hash of the task's grader, reference, the data it is
   * deployed over, its scale and the rate card (`referenceFingerprint`).
   * Absent on results from before this was recorded.
   */
  grader?: string;
  /** A hash of the source that was graded. Absent on results from before this was recorded. */
  source?: string;
  status: EvalTaskResult["status"];
  score: number;
  /** The required checks it failed, sorted. */
  failed: string[];
  /** The app's projected monthly bill, when one was projected. */
  monthlyUsd?: number;
}

/** What a result's own grading found, in the form an earlier one is kept in. */
export function gradingOf(r: CellResult): Grading {
  const bill = r.result.efficiency?.monthlyUsd;
  return {
    gradedAt: r.finishedAt,
    ...(r.grader ? { grader: r.grader } : {}),
    ...(r.source ? { source: r.source } : {}),
    status: r.result.status,
    score: r.result.score?.total ?? 0,
    failed: (r.result.checks ?? [])
      .filter((c) => isRequiredCheck(c) && !c.passed)
      .map((c) => c.id)
      .sort(),
    ...(typeof bill === "number" && Number.isFinite(bill) ? { monthlyUsd: bill } : {}),
  };
}

/** Every grading of a cell, oldest first; the last is the result itself. */
export function gradingsOf(r: CellResult): Grading[] {
  return [...(r.earlier ?? []), gradingOf(r)];
}

/** A verdict is the status and the required checks failed. Two gradings agree when theirs are the same. */
export function verdictOf(g: Grading): string {
  return g.failed.length ? `${g.status}, failing ${g.failed.join(", ")}` : g.status;
}

/**
 * How a cell's gradings compare.
 *
 * - `held`: every grading gave the same verdict.
 * - `unsettled`: two gradings of the same source by the same grader gave
 *   different verdicts. Nothing changed between them, so the verdict is
 *   decided by something the grader does not control.
 * - `moved`: the verdict differs, and never between two gradings known to
 *   be like for like: the grader changed, the source did, or one of them
 *   was not recorded.
 */
export type RegradeOutcome = "held" | "unsettled" | "moved";

export interface Regraded {
  cellId: string;
  taskId: string;
  gradings: Grading[];
  outcome: RegradeOutcome;
  /**
   * For a cell that is `unsettled`: the grader that graded it last has
   * graded this source more than once and said the same each time. The
   * grader that disagreed with itself was an earlier one, and whatever was
   * deciding its verdict, the one that stands now holds still.
   */
  settledSince: boolean;
  /** The source graded was not the same every time. The cell is one build no longer. */
  sourceChanged: boolean;
  /**
   * (max - min) / median of the bill across the gradings that are like the
   * latest (same grader, same source). Null with fewer than two of those.
   */
  billSpread: number | null;
}

const known = (a: string | undefined, b: string | undefined): boolean => a !== undefined && a === b;

/** Whether two gradings were of the same source by the same grader, as far as was recorded. */
export function likeForLike(a: Grading, b: Grading): boolean {
  return known(a.grader, b.grader) && known(a.source, b.source);
}

/** Cells graded more than once, in cell order. */
export function summarizeRegradings(results: CellResult[]): Regraded[] {
  const out: Regraded[] = [];
  for (const r of [...results].sort((a, b) => a.cell.id.localeCompare(b.cell.id))) {
    const gradings = gradingsOf(r);
    if (gradings.length < 2) continue;
    let differs = false;
    let unsettled = false;
    for (let i = 0; i < gradings.length; i++) {
      for (let j = i + 1; j < gradings.length; j++) {
        if (verdictOf(gradings[i]) === verdictOf(gradings[j])) continue;
        differs = true;
        if (likeForLike(gradings[i], gradings[j])) unsettled = true;
      }
    }
    const latest = gradings[gradings.length - 1];
    const likeLatest = gradings.filter((g) => g === latest || likeForLike(g, latest));
    const bills = likeLatest
      .map((g) => g.monthlyUsd)
      .filter((v): v is number => typeof v === "number");
    const mid = bills.length >= 2 ? median(bills) : 0;
    const sources = new Set(gradings.map((g) => g.source).filter((s) => s !== undefined));
    out.push({
      cellId: r.cell.id,
      taskId: r.cell.taskId,
      gradings,
      outcome: unsettled ? "unsettled" : differs ? "moved" : "held",
      settledSince: unsettled && likeLatest.length >= 2 && likeLatest.every((g) => verdictOf(g) === verdictOf(latest)),
      sourceChanged: sources.size > 1,
      billSpread: bills.length >= 2 && mid > 0 ? (Math.max(...bills) - Math.min(...bills)) / mid : null,
    });
  }
  return out;
}

const when = (iso: string): string => iso.replace("T", " ").slice(0, 16);
const short = (hash: string | undefined): string => (hash ? `\`${hash.slice(0, 8)}\`` : "not recorded");

/**
 * The report's section on cells graded more than once; empty when none was.
 *
 * The cells whose verdict held are counted and the others are shown grading
 * by grading, because a reader has to see which grading said what before
 * deciding which to believe.
 */
export function renderRegradings(results: CellResult[]): string[] {
  const regraded = summarizeRegradings(results);
  if (regraded.length === 0) return [];
  const total = regraded.reduce((n, r) => n + r.gradings.length, 0);
  const held = regraded.filter((r) => r.outcome === "held");
  const unsettled = regraded.filter((r) => r.outcome === "unsettled" && !r.settledSince);
  const since = regraded.filter((r) => r.outcome === "unsettled" && r.settledSince);
  const moved = regraded.filter((r) => r.outcome === "moved");
  const cells = (n: number) => `${n} ${n === 1 ? "cell" : "cells"}`;
  const lines = [
    "",
    "### Graded more than once",
    "",
    `${regraded.length} of ${results.length} cells were graded more than once, ${total} gradings in all. Everything above counts each cell's latest. A verdict is the status and the required checks failed.`,
    "",
    `- ${cells(held.length)} got the same verdict every time.`,
  ];
  if (moved.length > 0) {
    lines.push(
      `- ${cells(moved.length)} got a different verdict, and never from two gradings of the same source by the same grader: what graded it changed, or was not recorded.`,
    );
  }
  if (unsettled.length > 0) {
    lines.push(
      `- ${cells(unsettled.length)} got different verdicts from the same grader on the same source. Nothing changed between those gradings, so the verdict is not the build's alone, and the latest is no more to be believed than the one before it.`,
    );
  }
  if (since.length > 0) {
    lines.push(
      `- ${cells(since.length)} got different verdicts from an earlier grader on the same source, and the same verdict each time from the grader that graded it last. Something that grader does not hold still was deciding then; under the one that stands now, the verdict repeats.`,
    );
  }
  const changed = regraded.filter((r) => r.sourceChanged);
  if (changed.length > 0) {
    lines.push(
      `- ${cells(changed.length)} had a different source at one grading than at another (${changed.map((r) => `\`${r.cellId}\``).join(", ")}): the workspace was changed after the session, and its gradings are of more than one build.`,
    );
  }
  const spreads = regraded.map((r) => r.billSpread).filter((v): v is number => v !== null);
  if (spreads.length > 0) {
    lines.push(
      "",
      `Between like gradings (same grader, same source) a cell's bill differed by at most ${(Math.max(...spreads) * 100).toFixed(1)}% of its median, over ${cells(spreads.length)}.`,
    );
  }
  const shown = [...unsettled, ...since, ...moved];
  if (shown.length > 0) {
    lines.push("", "| Cell | Graded | Grader | Source | Verdict | Bill |", "|---|---|---|---|---|---:|");
    for (const r of shown) {
      for (const [i, g] of r.gradings.entries()) {
        lines.push(
          `| ${i === 0 ? `\`${r.cellId}\`${r.outcome !== "unsettled" ? "" : r.settledSince ? " (not settled by an earlier grader)" : " (not settled)"}` : ""} | ${when(g.gradedAt)} | ${short(g.grader)} | ${short(g.source)} | ${verdictOf(g)} | ${g.monthlyUsd === undefined ? "—" : `$${g.monthlyUsd.toFixed(2)}`} |`,
        );
      }
    }
  }
  return lines;
}
