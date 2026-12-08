// Core judgment logic for pr-approval-audit.
// Pure functions over GitHub REST-shaped data so fixtures can pin the rules.
//
// Rules (free-tool-spec.md §2):
// - A "valid approval" is a review with state APPROVED that was not later
//   DISMISSED, judged as of merge time (reviews submitted after merged_at
//   do not count). COMMENTED / CHANGES_REQUESTED never count as approval.
// - Bot approvals never count. Bot-authored PRs are tallied separately and
//   excluded from the main counts unless includeBots is set.
// - Author identity compares GitHub logins case-insensitively. A deleted
//   (ghost) author makes the PR UNKNOWN.
// - "Changed after approval" is judged by content identity, not by clock:
//   the merged head must match an independent approval's reviewed head
//   (review commit_id) by commit SHA or by tree SHA. Committer dates are
//   refreshed by rebases/amends without changing content, so dates alone
//   false-positive; dates are now only used to count offending commits.
// - Anything we cannot determine (missing review/commit history, or missing
//   commit/tree identity needed for the comparison) is UNKNOWN, never
//   silently PASS or FAIL.

export const REASONS = {
  SELF_APPROVED: "SELF_APPROVED",
  NO_APPROVAL: "NO_APPROVAL",
  COMMIT_AFTER_APPROVAL: "COMMIT_AFTER_APPROVAL",
};

function loginOf(user) {
  return user && typeof user.login === "string" ? user.login : null;
}

export function isBot(user) {
  const login = loginOf(user);
  if (!login) return false;
  if (user.type === "Bot") return true;
  return login.toLowerCase().endsWith("[bot]");
}

function timeOf(iso) {
  const t = Date.parse(iso ?? "");
  return Number.isNaN(t) ? null : t;
}

// Effective approvals as of merge time.
// Per reviewer, only their LAST decisive review at or before merge time
// counts: a later CHANGES_REQUESTED or DISMISSED supersedes that reviewer's
// earlier approval (matching GitHub's own review semantics). COMMENTED and
// PENDING reviews never supersede. The REST API represents a dismissal by
// mutating the original review's state to DISMISSED, so a dismissed approval
// simply never appears as APPROVED here; a dismissal that happened after
// merge cannot be distinguished via REST and is treated as invalid
// (conservative, audit-strict — see README "Decisions").
function effectiveApprovals(reviews, mergedAtMs) {
  const decisive = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
  const latestByUser = new Map();
  for (const r of reviews) {
    if (!r || !decisive.has(r.state)) continue;
    const submitted = timeOf(r.submitted_at);
    if (submitted === null || submitted > mergedAtMs) continue;
    const login = loginOf(r.user);
    if (!login || isBot(r.user)) continue;
    const key = login.toLowerCase();
    const prev = latestByUser.get(key);
    if (!prev || submitted >= prev.submittedMs) {
      latestByUser.set(key, {
        login,
        state: r.state,
        submitted_at: r.submitted_at,
        submittedMs: submitted,
        // commit_id is the PR head SHA the reviewer saw; it is the anchor
        // for the content-identity check below.
        commit_id: typeof r.commit_id === "string" && r.commit_id ? r.commit_id : null,
      });
    }
  }
  const out = [...latestByUser.values()]
    .filter((r) => r.state === "APPROVED")
    .map(({ login, submitted_at, submittedMs, commit_id }) => ({ login, submitted_at, submittedMs, commit_id }));
  out.sort((a, b) => a.submittedMs - b.submittedMs);
  return out;
}

function commitTimeMs(commit) {
  const c = commit?.commit;
  return timeOf(c?.committer?.date) ?? timeOf(c?.author?.date);
}

function shaOf(commit) {
  return commit && typeof commit.sha === "string" && commit.sha ? commit.sha : null;
}

function treeOf(commit) {
  const t = commit?.commit?.tree?.sha;
  return typeof t === "string" && t ? t : null;
}

// Was the exact content that merged approved by an independent reviewer?
// Identity, not timestamps: a rebase/amend/merge-queue rewrite refreshes the
// committer date (and usually the SHA) while keeping the tree identical, and
// field testing (facebook/react, 2026-12-07) showed date-only judgment
// false-positiving on exactly that. Conversely, a commit created before an
// approval but pushed after it carries an old date yet was never reviewed —
// identity catches that too.
//
// Returns {status:"approved", match:"sha"|"tree"} when the merged head is
// content an independent approval reviewed, {status:"changed", count} when
// identity data is complete and the head matches no approval, and
// {status:"unknown"} when identity data needed for the comparison is
// missing (no commit_id, unresolved tree, head not in the commit list) —
// UNKNOWN rather than a guessed PASS or FAIL.
//
// options.commitTrees maps commit SHA -> tree SHA for approved heads that
// are no longer in the PR commit list (rebased away); the caller fetches
// those via GET /repos/{owner}/{repo}/commits/{sha}.
function checkPostApproval(pr, independent, commits, mergedAtMs, options) {
  if (commits.length === 0) return { status: "unknown" };
  const bySha = new Map();
  for (const c of commits) {
    const s = shaOf(c);
    if (s) bySha.set(s, c);
  }
  const fetchedTrees = options.commitTrees ?? {};
  const treeForSha = (sha) => {
    const c = bySha.get(sha);
    if (c) return treeOf(c);
    const t = fetchedTrees instanceof Map ? fetchedTrees.get(sha) : fetchedTrees[sha];
    return typeof t === "string" && t ? t : null;
  };

  const headSha =
    (typeof pr?.head_sha === "string" && pr.head_sha ? pr.head_sha : null) ??
    (typeof pr?.head?.sha === "string" && pr.head.sha ? pr.head.sha : null) ??
    shaOf(commits[commits.length - 1]);
  const head = headSha ? bySha.get(headSha) ?? null : null;

  const approvedShas = new Set();
  const approvedTrees = new Set();
  let identityComplete = true;
  for (const a of independent) {
    if (!a.commit_id) {
      identityComplete = false;
      continue;
    }
    approvedShas.add(a.commit_id);
    const t = treeForSha(a.commit_id);
    if (t) approvedTrees.add(t);
    else identityComplete = false;
  }

  if (headSha && approvedShas.has(headSha)) return { status: "approved", match: "sha" };
  const headTree = head ? treeOf(head) : null;
  if (headTree && approvedTrees.has(headTree)) return { status: "approved", match: "tree" };
  if (!headSha || !head || !headTree) identityComplete = false;
  if (!identityComplete) return { status: "unknown" };

  // Identity is complete and the merged head matches no approval: the
  // content that landed was never independently approved. Count commits
  // dated after the last approval whose content is not itself approved
  // content (a tree-identical rewrite in between does not add to the count).
  const lastApprovalMs = independent[independent.length - 1].submittedMs;
  let count = 0;
  for (const c of commits) {
    const t = commitTimeMs(c);
    if (t === null || t <= lastApprovalMs || t > mergedAtMs) continue;
    const s = shaOf(c);
    const tr = treeOf(c);
    if ((s && approvedShas.has(s)) || (tr && approvedTrees.has(tr))) continue;
    count += 1;
  }
  // count can be 0 when the unapproved head was created before the approval
  // but pushed after it; the head itself is the offending change.
  return { status: "changed", count: Math.max(count, 1) };
}

/**
 * Evaluate one merged PR.
 * @param pr      {number,title,author,merged_at,url}
 * @param reviews array of reviews, or null when history could not be fetched
 * @param commits array of PR commits, or null when they could not be fetched
 * @param options {includeBots}
 * @returns {number,title,author,merged_at,url,result,reasons,approvals,bot,detail}
 */
export function evaluatePullRequest(pr, reviews, commits, options = {}) {
  const includeBots = options.includeBots === true;
  const authorLogin = loginOf(pr?.author);
  const base = {
    number: pr?.number ?? null,
    title: pr?.title ?? "",
    author: authorLogin,
    merged_at: pr?.merged_at ?? null,
    url: pr?.url ?? pr?.html_url ?? null,
    bot: isBot(pr?.author),
  };

  if (base.bot && !includeBots) {
    return { ...base, result: "BOT_EXCLUDED", reasons: [], approvals: [], detail: {} };
  }
  const mergedAtMs = timeOf(pr?.merged_at);
  if (!authorLogin || mergedAtMs === null || reviews === null || reviews === undefined) {
    return { ...base, result: "UNKNOWN", reasons: [], approvals: [], detail: {} };
  }

  const approvals = effectiveApprovals(reviews, mergedAtMs);
  const authorKey = authorLogin.toLowerCase();
  const selfApprovals = approvals.filter((a) => a.login.toLowerCase() === authorKey);
  const independent = approvals.filter((a) => a.login.toLowerCase() !== authorKey);

  const reasons = [];
  const detail = {};
  if (selfApprovals.length > 0) reasons.push(REASONS.SELF_APPROVED);
  if (independent.length === 0 && selfApprovals.length === 0) {
    reasons.push(REASONS.NO_APPROVAL);
  }

  if (independent.length > 0) {
    if (commits === null || commits === undefined) {
      if (reasons.length === 0) {
        return { ...base, result: "UNKNOWN", reasons: [], approvals, detail };
      }
    } else {
      const verdict = checkPostApproval(pr, independent, commits, mergedAtMs, options);
      if (verdict.status === "changed") {
        reasons.push(REASONS.COMMIT_AFTER_APPROVAL);
        detail.commitsAfterApproval = verdict.count;
      } else if (verdict.status === "unknown") {
        if (reasons.length === 0) {
          return { ...base, result: "UNKNOWN", reasons: [], approvals, detail };
        }
        detail.postApprovalUnknown = true;
      } else {
        detail.contentMatch = verdict.match;
      }
    }
  }

  return {
    ...base,
    result: reasons.length > 0 ? "FAIL" : "PASS",
    reasons,
    approvals,
    detail,
  };
}

export function summarize(results) {
  const s = {
    scanned: 0,
    bot_excluded: 0,
    pass: 0,
    fail: 0,
    unknown: 0,
    fail_reasons: {
      [REASONS.NO_APPROVAL]: 0,
      [REASONS.SELF_APPROVED]: 0,
      [REASONS.COMMIT_AFTER_APPROVAL]: 0,
    },
  };
  for (const r of results) {
    if (r.result === "BOT_EXCLUDED") {
      s.bot_excluded += 1;
      continue;
    }
    s.scanned += 1;
    if (r.result === "PASS") s.pass += 1;
    else if (r.result === "FAIL") {
      s.fail += 1;
      for (const reason of r.reasons) s.fail_reasons[reason] += 1;
    } else s.unknown += 1;
  }
  return s;
}
