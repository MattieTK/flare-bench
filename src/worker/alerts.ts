import type { MigrationRunDiff, MigrationRunSummary } from "@flare-bench/core";
import type { Env } from "./env.ts";

/**
 * Posts a structured webhook notification (compatible with Slack, Discord, and
 * generic webhooks) when a `cf` release sweep completes or any framework changes status.
 */
export async function notifyMigrationCompletion(
  env: Env,
  params: {
    headRun: MigrationRunSummary;
    diff: MigrationRunDiff | null;
    weightedScore: number;
  },
): Promise<{ sent: boolean; reason?: string }> {
  const webhookUrl = env.ALERT_WEBHOOK_URL?.trim();
  if (!webhookUrl) {
    return { sent: false, reason: "no_webhook_url" };
  }

  const { headRun, diff, weightedScore } = params;
  const isReleaseRun = headRun.triggeredBy.startsWith("cf-release:");
  const hasChanges = Boolean(
    diff && (diff.improvedCount > 0 || diff.regressedCount > 0),
  );

  if (!isReleaseRun && !hasChanges) {
    return { sent: false, reason: "no_release_or_regression" };
  }

  const baseUrl = (env.PUBLIC_BASE_URL || "https://flare-bench.tk.gg").replace(
    /\/+$/,
    "",
  );
  const deepLink = `${baseUrl}/migrations?run=${encodeURIComponent(headRun.id)}#diff`;

  const improved = diff
    ? diff.deltas
        .filter((d) => d.change === "improved")
        .map((d) => d.frameworkId)
    : [];
  const regressed = diff
    ? diff.deltas
        .filter((d) => d.change === "regressed")
        .map((d) => d.frameworkId)
    : [];

  const scoreDeltaStr = diff
    ? ` (${diff.scoreDelta >= 0 ? "+" : ""}${diff.scoreDelta.toFixed(1)})`
    : "";
  const funcDeltaStr = diff
    ? ` (${diff.functionalDelta >= 0 ? "+" : ""}${diff.functionalDelta})`
    : "";

  const lines = [
    `flare-bench cf@${headRun.cfVersion} sweep complete (${headRun.triggeredBy})`,
    `Score: ${weightedScore.toFixed(1)}/100${scoreDeltaStr} · Functional: ${headRun.passed}/${headRun.totalFrameworks}${funcDeltaStr}`,
  ];
  if (improved.length > 0) {
    lines.push(`Improved (${improved.length}): ${improved.join(", ")}`);
  }
  if (regressed.length > 0) {
    lines.push(`Regressed (${regressed.length}): ${regressed.join(", ")}`);
  }
  lines.push(`Inspect diff: ${deepLink}`);

  const summaryText = lines.join("\n");

  const payload = {
    event: "flare_bench.migration_completed",
    runId: headRun.id,
    cfVersion: headRun.cfVersion,
    triggeredBy: headRun.triggeredBy,
    weightedScore,
    scoreDelta: diff?.scoreDelta ?? null,
    passed: headRun.passed,
    partial: headRun.partial,
    failed: headRun.failed,
    totalFrameworks: headRun.totalFrameworks,
    functionalDelta: diff?.functionalDelta ?? null,
    baseRunId: diff?.baseRun.id ?? null,
    baseCfVersion: diff?.baseRun.cfVersion ?? null,
    improved,
    regressed,
    url: deepLink,
    text: summaryText,
    content: summaryText,
  };

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { sent: false, reason: `http_${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    return {
      sent: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
