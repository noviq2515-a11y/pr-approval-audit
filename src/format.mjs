// Human table + machine JSON output (spec §5).

export function buildReport({ repo, base, since, until, codeowners, truncated, totalMerged, summary, results }) {
  return {
    tool: "pr-approval-audit",
    version: "0.1.0",
    repo,
    base,
    period: { since, until },
    codeowners_present: codeowners === true,
    ...(truncated ? { truncated: true, total_merged_in_period: totalMerged } : {}),
    summary,
    pull_requests: results
      .filter((r) => r.result !== "BOT_EXCLUDED")
      .map((r) => ({
        number: r.number,
        title: r.title,
        author: r.author,
        merged_at: r.merged_at,
        result: r.result,
        reasons: r.reasons,
        approvals: r.approvals.map((a) => ({ login: a.login, submitted_at: a.submitted_at })),
        ...(r.detail?.commitsAfterApproval
          ? { commits_after_approval: r.detail.commitsAfterApproval }
          : {}),
        url: r.url,
      })),
  };
}

export function formatTable(report, { interviewUrl = "" } = {}) {
  const s = report.summary;
  const lines = [];
  lines.push(
    `pr-approval-audit — ${report.repo} (base: ${report.base}, ${report.period.since}..${report.period.until})`,
  );
  lines.push(`Scanned: ${s.scanned} merged PRs (excluded: ${s.bot_excluded} bot PRs)`);
  if (report.truncated) {
    lines.push(`Note: --limit applied; ${report.total_merged_in_period} PRs merged in the period, only the newest were evaluated.`);
  }
  if (report.codeowners_present) {
    lines.push("Note: CODEOWNERS file present (required-owner rules are not evaluated by this tool).");
  }
  lines.push("");
  lines.push("Result  Count");
  lines.push(`PASS    ${s.pass}`);
  lines.push(`FAIL    ${s.fail}`);
  lines.push(`  NO_APPROVAL            ${s.fail_reasons.NO_APPROVAL}`);
  lines.push(`  SELF_APPROVED          ${s.fail_reasons.SELF_APPROVED}`);
  lines.push(`  COMMIT_AFTER_APPROVAL  ${s.fail_reasons.COMMIT_AFTER_APPROVAL}`);
  lines.push(`UNKNOWN ${s.unknown}`);
  const fails = report.pull_requests.filter((p) => p.result === "FAIL");
  if (fails.length > 0) {
    lines.push("");
    lines.push("Failing PRs:");
    for (const p of fails.slice(0, 20)) {
      const extra = p.commits_after_approval ? ` (+${p.commits_after_approval} commits after approval)` : "";
      lines.push(`  #${p.number}  ${p.reasons.join(",")}  by ${p.author}  merged ${String(p.merged_at).slice(0, 10)}${extra}`);
    }
    if (fails.length > 20) lines.push(`  ... and ${fails.length - 20} more (see JSON output)`);
  }
  lines.push("");
  lines.push(
    "Auditors ask for exactly this evidence (SOC 2 CC8.1 / ISO 27001 A.8.32)." +
      (interviewUrl ? ` Building the Jira-side pack: ${interviewUrl}` : ""),
  );
  return lines.join("\n");
}
