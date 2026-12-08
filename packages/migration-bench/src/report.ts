import type {
  FailureClassification,
  MigrationRunSummary,
  MigrationStageResult,
  TransferAuditReport,
} from "@flare-bench/core";

export function classifyMigrationFailure(
  stages: MigrationStageResult[],
  audit: TransferAuditReport,
): FailureClassification {
  const failed = stages.find((s) => s.status === "fail");
  if (!failed) {
    return audit.passed ? "none" : "config_incomplete";
  }

  const combinedErr = `${failed.summary}\n${failed.stderrSnippet ?? ""}\n${failed.stdoutSnippet ?? ""}`;
  if (/timed out/i.test(combinedErr)) {
    return "timeout";
  }

  switch (failed.stage) {
    case "generate":
      return "generator_error";
    case "migrate":
      if (/does not support .* projects yet|can't set up .* automatically yet|cannot be automatically configured|not supported by cf/i.test(combinedErr)) {
        return "framework_unsupported";
      }
      if (/install|ERR_PNPM|npm error|ERESOLVE/i.test(combinedErr)) {
        return "install_failed";
      }
      if (/detect|no framework|could not detect/i.test(combinedErr)) {
        return "detection_failed";
      }
      return "config_incomplete";
    case "audit":
      return "config_incomplete";
    case "build":
      if (/no build output found|\.cloudflare\/output|output\/v1|config\.json/i.test(combinedErr)) {
        return "build_output_invalid";
      }
      return "build_failed";
    case "deploy_dry_run":
      return "dry_run_failed";
    case "workers_check":
      return "startup_check_failed";
    case "smoke_test":
      return "runtime_smoke_failed";
  }
}

export function buildMigrationReport(summary: MigrationRunSummary): {
  markdown: string;
  json: string;
} {
  const results = summary.results ?? [];
  const lines: string[] = [
    `# flare-bench \`cf\` Migration Compatibility Matrix`,
    "",
    `- **Run ID:** \`${summary.id}\``,
    `- **cf Version:** \`${summary.cfVersion}\``,
    `- **Triggered By:** \`${summary.triggeredBy}\``,
    `- **Summary:** ${summary.passed} PASS / ${summary.partial} PARTIAL / ${summary.failed} FAIL (${summary.totalFrameworks} total)`,
    "",
    `| Framework | Mode | Gen | Mig | Aud | Bld | Dry | Chk | Smk | Status | Attempts | Bundle (KB) | Smoke TTFB | Failure Class |`,
    `|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---|`,
  ];

  const icon = (st: "pass" | "fail" | "skip" | undefined) => {
    if (st === "pass") return "PASS";
    if (st === "fail") return "FAIL";
    return "-";
  };

  for (const r of results) {
    const byStage = new Map(r.stages.map((s) => [s.stage, s.status]));
    const kb = r.bundleGzipBytes > 0 ? (r.bundleGzipBytes / 1024).toFixed(1) : "-";
    const ttfb = r.smokeTtfbMs > 0 ? `${r.smokeTtfbMs.toFixed(0)}ms` : "-";
    const attemptsLabel = r.flakyRecovered
      ? `${r.attempts ?? 2} (flaky-pass)`
      : String(r.attempts ?? 1);
    lines.push(
      `| ${r.frameworkName} | \`${r.migrationMode}\` | ${icon(byStage.get("generate"))} | ${icon(byStage.get("migrate"))} | ${icon(byStage.get("audit"))} | ${icon(byStage.get("build"))} | ${icon(byStage.get("deploy_dry_run"))} | ${icon(byStage.get("workers_check"))} | ${icon(byStage.get("smoke_test"))} | **${r.status.toUpperCase()}** | ${attemptsLabel} | ${kb} | ${ttfb} | \`${r.failureClass}\` |`,
    );
  }

  return {
    markdown: lines.join("\n") + "\n",
    json: JSON.stringify(summary, null, 2),
  };
}
