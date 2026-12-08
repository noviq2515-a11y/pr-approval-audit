# pr-approval-audit

> **How many of your merged PRs were approved by their own author — or by nobody?**
> `pr-approval-audit` scans your repo and counts self-approved, unapproved, and approved-then-changed PRs: the exact gaps SOC 2 CC8.1 auditors sample for.
> One command, read-only, nothing leaves your machine.

## What it checks

For every PR merged into the base branch in the period (default: last 90 days), judged as of merge time:

| Check | Fails when | Reason |
|---|---|---|
| Self-approval | A valid approval came from the PR author | `SELF_APPROVED` |
| No approval | No valid independent approval existed at merge time | `NO_APPROVAL` |
| Changed after approval | The merged head's content matches no valid independent approval (by commit/tree identity) | `COMMIT_AFTER_APPROVAL` |

Rules that matter:

- A "valid approval" is an `APPROVED` review that still stands at merge time. Per reviewer, only their **last decisive review** counts: a later `CHANGES_REQUESTED` or dismissal supersedes that reviewer's earlier approval (matching GitHub's own review semantics). `COMMENTED` never counts and never supersedes.
- Reviews submitted **after** the merge never count.
- Bot approvals never count. Bot-authored PRs (dependabot, renovate, …) are tallied separately and excluded unless `--include-bots` is set; a human approving a bot PR counts normally.
- Merge method (merge / squash / rebase) does not change the judgment; commits come from the PR commits API, not from walking the merge commit.
- "Changed after approval" is judged by **content identity**, not by clock: the merged head must match a valid independent approval's reviewed head (the review's `commit_id`) by commit SHA or by tree SHA. A rebase/amend/merge-queue rewrite that only refreshes dates (or the SHA) while keeping the tree identical is not a change after approval.
- Anything that cannot be determined — missing review history, deleted (ghost) author, or missing commit/tree identity needed for the comparison — is reported as `UNKNOWN`, counted separately, never silently passed or failed.

## What this does not do

- **No Jira matching, no audit pack.** This counts approval gaps in GitHub only. Turning changes into auditor-ready evidence (ticket ↔ PR ↔ approver ↔ deployment, sampling, hashes, PDF/CSV) is the paid product this tool is a free companion to.
- **No CODEOWNERS or policy judgment.** CODEOWNERS presence is noted, but required-owner rules and "two approvals required" policies are not evaluated.
- **No AI-code attribution.** Detecting changes where the person who directed an AI agent also approved the result is a product feature, not in this tool.
- **No uploading, hosting, or telemetry.** No GitHub Action, no web UI, no server. Results are printed or written to a file you choose. Only PR numbers, authors, approvers and timestamps are fetched — never diffs or code.
- GitHub only (no Bitbucket/GitLab).

## Usage

```sh
# recommended: read-only token (5,000 req/hour, private repos work)
GITHUB_TOKEN=<read-only token> npx pr-approval-audit owner/repo

# no token: public repos only, 60 req/hour — keep it short
npx pr-approval-audit owner/repo --limit 20
```

From a clone: `node bin/pr-approval-audit.mjs owner/repo` (Node ≥ 18, zero dependencies).

Options:

| Option | Meaning |
|---|---|
| `--since YYYY-MM-DD` | Period start (default: 90 days before `--until`) |
| `--until YYYY-MM-DD` | Period end (default: today) |
| `--base BRANCH` | Base branch (default: repository default branch) |
| `--limit N` | Evaluate at most N merged PRs, newest first (truncation is flagged in the output) |
| `--include-bots` | Include bot-authored PRs in the main counts |
| `--format table\|json` | Output format (default: table) |
| `--out FILE` | Also write the report to FILE |
| `--interview-url URL` | Link printed in the footer |

Exit codes: `0` no FAIL, `1` at least one FAIL, `2` execution error (including rate limits — narrow the period or set a token and re-run; partial results are never reported as complete).

Token scope: read-only is enough (fine-grained: Pull requests: Read + Metadata: Read; classic: `repo` for private repos). The token is read from the environment only — never stored, never logged, never sent anywhere except `api.github.com`.

Example output:

```
pr-approval-audit — acme/widgets (base: main, 2026-09-07..2026-12-05)
Scanned: 128 merged PRs (excluded: 14 bot PRs)

Result  Count
PASS    109
FAIL     15
  NO_APPROVAL            9
  SELF_APPROVED          2
  COMMIT_AFTER_APPROVAL  4
UNKNOWN 4
```

## Implementation notes

- **Stack: Node.js (≥ 18), zero dependencies.** Chosen for `npx` one-command distribution to the target audience (compliance leads and engineering managers who live in Node tooling), and because Node's built-in `fetch` and `node:test` keep the whole tool dependency-free — nothing to install, nothing to trust beyond Node itself.
- GitHub REST API v3 only (no GraphQL): review history with timestamps is fully available via REST, and the logic stays easy to audit. Requests are serial with full pagination; a rate-limit response stops the run with guidance instead of returning partial counts.
- Judgment logic is pure functions over REST-shaped data, pinned by fixture tests: `npm test` (38 tests, no network needed).

### Decisions on ambiguous points

- **Dismissals after merge:** the REST API mutates a dismissed review's state to `DISMISSED` and exposes no dismissal timestamp, so "dismissed after merge" cannot be distinguished from "dismissed before merge". Dismissed approvals are treated as invalid (audit-strict). If this misjudges a PR in your repo, it will show as `NO_APPROVAL` — check the PR timeline.
- **Self-approval:** GitHub normally prevents approving your own PR, so `SELF_APPROVED` should be rare on GitHub. The check is kept because auditors ask the question, and because author identity can differ from the approver of record in edge cases (account changes, imported history). A self-approval is reported as `SELF_APPROVED` only (not also `NO_APPROVAL`), even when no independent approval exists — it is the more specific diagnosis. A self-approval alongside a valid independent approval still fails: the author's own approval on the record is itself an audit finding.
- **"Commit after approval" identity:** judged by content, not by committer date. Field testing on `facebook/react` (2026-12-07) showed date-only judgment flagging 2 of 8 sampled PRs whose committer date had been refreshed by a rebase/merge-queue rewrite even though the approved commit is what merged. The merged head now passes if its SHA equals an approval's `commit_id`, or its tree SHA equals that approved head's tree SHA. Dates are used only to count offending commits once identity proves the merged content was never approved; a commit created before an approval but pushed after it is caught by identity (its tree matches no approval) even though its date predates the approval. Limits, honestly:
  - Tree equality means identical file content. A message-only amend, a parent-only change, or a rebase onto a newer base that produces the same tree passes — the code that landed is the code that was approved. Merge-conflict-resolution and base-update commits change the tree, so they still count as changes after approval unless re-approved — auditors are strict, and so is this tool.
  - If identity data needed for the comparison is missing — a review without `commit_id`, an approved head whose tree cannot be resolved, a merged head absent from the PR commit list (e.g. the API's 250-commit cap), or an empty commit list — the PR is `UNKNOWN`, never a guessed PASS or FAIL.
  - Resolving a rebased-away approved head costs one extra request (`GET /repos/{owner}/{repo}/commits/{sha}`) per distinct approved head missing from the PR commit list, and only for PRs whose merged head is not itself an approved `commit_id`. In the common cases (head approved as-is, or approved head still in the list) the extra cost is zero.
- **Merging your own PR** is not a failure by itself. This tool judges approval independence only; merge permissions are a separate control.

## Status

v0.1.0: CLI, GitHub REST client (pagination + rate-limit stop, unauthenticated mode), judgment logic with fixture tests. Field-verified against live repositories (2026-12-07): 16 merged PRs across `facebook/react` and `sindresorhus/is-plain-obj` were judged and cross-checked against the underlying review/commit data. That verification found `COMMIT_AFTER_APPROVAL` false-positiving on rebase/merge-queue workflows (2 of 8 React samples: committer date refreshed, approved content unchanged); the check now judges by commit/tree identity (see Decisions), and re-verification of those exact PRs (`#38518`, `#38519`) plus controls passes with the fix. Public release is still pending.

This tool was developed with AI assistance (Muse, operated by NOVIQ) and is maintained under human review — fittingly, changes to it are not self-approved.

---

Auditors ask for exactly this evidence. We're interviewing Jira Cloud teams about building the Jira-side evidence pack (change → ticket → approver → deployment) — if evidence collection before your last audit took hours, we'd like to hear about it.
