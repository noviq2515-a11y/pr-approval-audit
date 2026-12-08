// CLI: pr-approval-audit owner/repo [...] [options]
// Exit codes: 0 = no FAIL, 1 = at least one FAIL, 2 = execution error.

import { writeFile } from "node:fs/promises";
import { createGitHubClient, RateLimitError } from "./github.mjs";
import { evaluatePullRequest, summarize } from "./evaluate.mjs";
import { buildReport, formatTable } from "./format.mjs";

const DAY = 24 * 60 * 60 * 1000;

export function parseArgs(argv) {
  const opts = { repos: [], format: "table", includeBots: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[i];
    };
    if (a === "--since") opts.since = next();
    else if (a === "--until") opts.until = next();
    else if (a === "--base") opts.base = next();
    else if (a === "--format") opts.format = next();
    else if (a === "--out") opts.out = next();
    else if (a === "--interview-url") opts.interviewUrl = next();
    else if (a === "--limit") {
      const n = Number(next());
      if (!Number.isInteger(n) || n <= 0) throw new Error("--limit must be a positive integer");
      opts.limit = n;
    }
    else if (a === "--include-bots") opts.includeBots = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a.startsWith("--")) throw new Error(`Unknown option: ${a}`);
    else opts.repos.push(a);
  }
  if (opts.format !== "table" && opts.format !== "json") {
    throw new Error(`--format must be "table" or "json", got "${opts.format}"`);
  }
  for (const r of opts.repos) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(r)) throw new Error(`Repository must be owner/repo, got "${r}"`);
  }
  return opts;
}

function dateMs(value, fallback) {
  if (!value) return fallback;
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`Invalid date: ${value}`);
  return t;
}

// Resolve tree SHAs for approved heads that are no longer in the PR commit
// list (rebased/amended away), so evaluate.mjs can compare content by tree.
// Cost: zero extra requests when the merged head is itself an approved
// commit_id or every approved head is still in the commit list (the common
// cases); otherwise one GET /commits/{sha} per distinct approved head that
// is missing from the list (typically one). Unresolvable trees are left
// missing on purpose: the PR is then reported UNKNOWN, never guessed.
async function fetchApprovedTrees(client, owner, repo, pr, reviews, commits) {
  const trees = {};
  if (!reviews || !commits || commits.length === 0) return trees;
  const authorKey = (pr.user?.login ?? "").toLowerCase();
  const mergedAtMs = Date.parse(pr.merged_at ?? "");
  const commitShas = new Set(commits.map((c) => c?.sha).filter(Boolean));
  const headSha = pr.head?.sha ?? commits[commits.length - 1]?.sha;
  const approvalIds = new Set();
  for (const r of reviews) {
    if (r?.state !== "APPROVED" || !r.commit_id) continue;
    const login = r.user?.login?.toLowerCase();
    if (!login || login === authorKey) continue;
    const t = Date.parse(r.submitted_at ?? "");
    if (Number.isNaN(t) || t > mergedAtMs) continue;
    approvalIds.add(r.commit_id);
  }
  if (headSha && approvalIds.has(headSha)) return trees;
  for (const sha of approvalIds) {
    if (commitShas.has(sha)) continue;
    try {
      const c = await client.getCommit(owner, repo, sha);
      const t = c?.commit?.tree?.sha;
      if (typeof t === "string" && t) trees[sha] = t;
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      // Leave unresolved: evaluate reports UNKNOWN for this PR.
    }
  }
  return trees;
}

export async function auditRepo(client, ownerRepo, opts, now = Date.now()) {
  const [owner, repo] = ownerRepo.split("/");
  const untilMs = dateMs(opts.until, now);
  const sinceMs = dateMs(opts.since, untilMs - 90 * DAY);
  const repoInfo = await client.getRepo(owner, repo);
  const base = opts.base ?? repoInfo.default_branch;
  const codeowners = await client.hasCodeowners(owner, repo);
  const allPrs = await client.listMergedPullRequests(owner, repo, { base, sinceMs, untilMs });
  // PRs come back newest-created first; --limit keeps the newest N merged PRs.
  const prs = opts.limit ? allPrs.slice(0, opts.limit) : allPrs;
  const truncated = prs.length < allPrs.length;

  const results = [];
  for (const pr of prs) {
    let reviews = null;
    let commits = null;
    try {
      reviews = await client.listReviews(owner, repo, pr.number);
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      reviews = null; // cannot determine -> UNKNOWN, counted separately
    }
    try {
      commits = await client.listCommits(owner, repo, pr.number);
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      commits = null;
    }
    const commitTrees = await fetchApprovedTrees(client, owner, repo, pr, reviews, commits);
    results.push(
      evaluatePullRequest(
        {
          number: pr.number,
          title: pr.title,
          author: pr.user,
          merged_at: pr.merged_at,
          url: pr.html_url,
          head_sha: pr.head?.sha ?? null,
        },
        reviews,
        commits,
        { includeBots: opts.includeBots, commitTrees },
      ),
    );
  }

  return buildReport({
    repo: ownerRepo,
    base,
    since: new Date(sinceMs).toISOString().slice(0, 10),
    until: new Date(untilMs).toISOString().slice(0, 10),
    codeowners,
    truncated,
    totalMerged: allPrs.length,
    summary: summarize(results),
    results,
  });
}

const HELP = `pr-approval-audit — count merged PRs approved by their own author, by nobody, or changed after approval.

Usage:
  pr-approval-audit owner/repo [owner/repo ...] [options]
  GITHUB_TOKEN=<read-only token> pr-approval-audit owner/repo   (recommended)

Without GITHUB_TOKEN the tool runs unauthenticated: public repos only and
GitHub's 60 requests/hour limit, so keep the period short or use --limit.
With a token the limit is 5,000/hour and private repos work.

Options:
  --since YYYY-MM-DD     Period start (default: 90 days before --until)
  --until YYYY-MM-DD     Period end (default: today)
  --base BRANCH          Base branch (default: repository default branch)
  --limit N              Evaluate at most N merged PRs (newest first)
  --include-bots         Include bot-authored PRs in the main counts
  --format table|json    Output format (default: table)
  --out FILE             Also write the report to FILE
  --interview-url URL    Link printed in the footer

Exit codes: 0 no FAIL, 1 at least one FAIL, 2 execution error.
The token is read from the environment only; it is never stored or logged.
Only PR numbers, authors, approvers and timestamps are fetched.`;

export async function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  if (opts.help || opts.repos.length === 0) {
    console.log(HELP);
    return opts.help ? 0 : 2;
  }
  let client;
  try {
    client = createGitHubClient({ token: env.GITHUB_TOKEN });
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  if (!client.authenticated) {
    console.error(
      "Note: GITHUB_TOKEN not set — running unauthenticated (public repos only, 60 requests/hour). " +
        "Set a read-only GITHUB_TOKEN for 5,000/hour and private repos.",
    );
  }

  let anyFail = false;
  const outputs = [];
  try {
    for (const r of opts.repos) {
      const report = await auditRepo(client, r, opts);
      if (report.summary.fail > 0) anyFail = true;
      outputs.push(opts.format === "json" ? JSON.stringify(report, null, 2) : formatTable(report, opts));
    }
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  const text = outputs.join("\n\n");
  console.log(text);
  if (opts.out) await writeFile(opts.out, `${text}\n`, "utf8");
  return anyFail ? 1 : 0;
}
