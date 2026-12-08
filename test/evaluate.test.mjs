import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluatePullRequest, summarize, REASONS } from "../src/evaluate.mjs";
import { parseArgs, auditRepo } from "../src/cli.mjs";
import { createGitHubClient } from "../src/github.mjs";

const user = (login, type = "User") => ({ login, type });
const pr = (over = {}) => ({
  number: 1,
  title: "Change",
  author: user("alice"),
  merged_at: "2026-12-05T12:00:00Z",
  url: "https://github.com/acme/widgets/pull/1",
  ...over,
});
const review = (login, state, submitted_at, type = "User", commit_id = null) => ({
  user: user(login, type),
  state,
  submitted_at,
  commit_id,
});
// Default identity: sha/tree derived from the date, so distinct dates are
// distinct content unless a test overrides sha/tree to model a rewrite.
const commit = (date, opts = {}) => ({
  sha: opts.sha ?? `sha@${date}`,
  commit: {
    committer: { date },
    author: { date },
    tree: { sha: opts.tree ?? `tree@${date}` },
  },
});

test("independent approval before merge, no later commits -> PASS", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "sha@2026-12-05T09:00:00Z")],
    [commit("2026-12-05T09:00:00Z")],
  );
  assert.equal(r.result, "PASS");
  assert.deepEqual(r.reasons, []);
  assert.equal(r.detail.contentMatch, "sha");
});

test("no reviews at all -> NO_APPROVAL", () => {
  const r = evaluatePullRequest(pr(), [], [commit("2026-12-05T09:00:00Z")]);
  assert.equal(r.result, "FAIL");
  assert.deepEqual(r.reasons, [REASONS.NO_APPROVAL]);
});

test("commented / changes-requested reviews never count as approval", () => {
  const r = evaluatePullRequest(
    pr(),
    [
      review("bob", "COMMENTED", "2026-12-05T10:00:00Z"),
      review("carol", "CHANGES_REQUESTED", "2026-12-05T10:30:00Z"),
    ],
    [],
  );
  assert.deepEqual(r.reasons, [REASONS.NO_APPROVAL]);
});

test("author approving own PR -> SELF_APPROVED (case-insensitive)", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("Alice", "APPROVED", "2026-12-05T10:00:00Z")],
    [],
  );
  assert.equal(r.result, "FAIL");
  assert.deepEqual(r.reasons, [REASONS.SELF_APPROVED]);
});

test("self-approval alongside independent approval still flags SELF_APPROVED", () => {
  const r = evaluatePullRequest(
    pr(),
    [
      review("alice", "APPROVED", "2026-12-05T09:00:00Z"),
      review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "sha@2026-12-05T08:00:00Z"),
    ],
    [commit("2026-12-05T08:00:00Z")],
  );
  assert.deepEqual(r.reasons, [REASONS.SELF_APPROVED]);
});

test("dismissed approval only -> NO_APPROVAL", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "DISMISSED", "2026-12-05T10:00:00Z")],
    [],
  );
  assert.deepEqual(r.reasons, [REASONS.NO_APPROVAL]);
});

test("dismissed then re-approved: judged on the later valid approval", () => {
  const r = evaluatePullRequest(
    pr(),
    [
      review("bob", "DISMISSED", "2026-12-05T09:00:00Z"),
      review("bob", "APPROVED", "2026-12-05T11:00:00Z", "User", "sha@2026-12-05T10:30:00Z"),
    ],
    [commit("2026-12-05T10:30:00Z")],
  );
  assert.equal(r.result, "PASS");
});

test("commit after last independent approval -> COMMIT_AFTER_APPROVAL with count", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "sha@2026-12-05T09:00:00Z")],
    [
      commit("2026-12-05T09:00:00Z"),
      commit("2026-12-05T10:30:00Z"),
      commit("2026-12-05T11:00:00Z"),
    ],
  );
  assert.equal(r.result, "FAIL");
  assert.deepEqual(r.reasons, [REASONS.COMMIT_AFTER_APPROVAL]);
  assert.equal(r.detail.commitsAfterApproval, 2);
});

test("approval submitted after merge does not count", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T13:00:00Z")],
    [],
  );
  assert.deepEqual(r.reasons, [REASONS.NO_APPROVAL]);
});

test("bot approvals do not count", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("github-actions[bot]", "APPROVED", "2026-12-05T10:00:00Z", "Bot")],
    [],
  );
  assert.deepEqual(r.reasons, [REASONS.NO_APPROVAL]);
});

test("bot-authored PR is excluded by default, included on request", () => {
  const botPr = pr({ author: user("dependabot[bot]", "Bot") });
  const reviews = [review("alice", "APPROVED", "2026-12-05T10:00:00Z", "User", "sha@2026-12-05T09:00:00Z")];
  const commits = [commit("2026-12-05T09:00:00Z")];
  assert.equal(evaluatePullRequest(botPr, reviews, commits).result, "BOT_EXCLUDED");
  assert.equal(
    evaluatePullRequest(botPr, reviews, commits, { includeBots: true }).result,
    "PASS",
  );
});

test("ghost author -> UNKNOWN", () => {
  const r = evaluatePullRequest(pr({ author: null }), [], []);
  assert.equal(r.result, "UNKNOWN");
});

test("missing review history -> UNKNOWN; missing commits after approval -> UNKNOWN", () => {
  assert.equal(evaluatePullRequest(pr(), null, []).result, "UNKNOWN");
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z")],
    null,
  );
  assert.equal(r.result, "UNKNOWN");
});

test("summarize tallies pass/fail/unknown and reasons, bots separate", () => {
  const results = [
    evaluatePullRequest(
      pr({ number: 1 }),
      [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "sha@2026-12-05T09:00:00Z")],
      [commit("2026-12-05T09:00:00Z")],
    ),
    evaluatePullRequest(pr({ number: 2 }), [], []),
    evaluatePullRequest(pr({ number: 3 }), null, []),
    evaluatePullRequest(pr({ number: 4, author: user("renovate[bot]", "Bot") }), [], []),
  ];
  const s = summarize(results);
  assert.equal(s.scanned, 3);
  assert.equal(s.bot_excluded, 1);
  assert.equal(s.pass, 1);
  assert.equal(s.fail, 1);
  assert.equal(s.unknown, 1);
  assert.equal(s.fail_reasons.NO_APPROVAL, 1);
});

test("parseArgs validates repos and options", () => {
  const o = parseArgs(["acme/widgets", "--since", "2026-09-01", "--format", "json", "--include-bots"]);
  assert.deepEqual(o.repos, ["acme/widgets"]);
  assert.equal(o.format, "json");
  assert.equal(o.includeBots, true);
  assert.throws(() => parseArgs(["not-a-repo"]), /owner\/repo/);
  assert.throws(() => parseArgs(["acme/widgets", "--bogus"]), /Unknown option/);
});

test("approval superseded by same reviewer's later changes-requested -> NO_APPROVAL", () => {
  const r = evaluatePullRequest(
    pr(),
    [
      review("bob", "APPROVED", "2026-12-05T09:00:00Z"),
      review("bob", "CHANGES_REQUESTED", "2026-12-05T10:00:00Z"),
    ],
    [commit("2026-12-05T08:00:00Z")],
  );
  assert.deepEqual(r.reasons, [REASONS.NO_APPROVAL]);
});

test("changes-requested then re-approved by same reviewer -> PASS", () => {
  const r = evaluatePullRequest(
    pr(),
    [
      review("bob", "CHANGES_REQUESTED", "2026-12-05T09:00:00Z"),
      review("bob", "APPROVED", "2026-12-05T11:00:00Z", "User", "sha@2026-12-05T10:30:00Z"),
    ],
    [commit("2026-12-05T10:30:00Z")],
  );
  assert.equal(r.result, "PASS");
});

test("a later COMMENTED review does not supersede an approval", () => {
  const r = evaluatePullRequest(
    pr(),
    [
      review("bob", "APPROVED", "2026-12-05T09:00:00Z", "User", "sha@2026-12-05T08:00:00Z"),
      review("bob", "COMMENTED", "2026-12-05T10:00:00Z"),
    ],
    [commit("2026-12-05T08:00:00Z")],
  );
  assert.equal(r.result, "PASS");
});

test("one reviewer superseding does not cancel another reviewer's approval", () => {
  const r = evaluatePullRequest(
    pr(),
    [
      review("bob", "APPROVED", "2026-12-05T09:00:00Z"),
      review("bob", "CHANGES_REQUESTED", "2026-12-05T10:00:00Z"),
      review("carol", "APPROVED", "2026-12-05T09:30:00Z", "User", "sha@2026-12-05T08:00:00Z"),
    ],
    [commit("2026-12-05T08:00:00Z")],
  );
  assert.equal(r.result, "PASS");
  assert.deepEqual(r.approvals.map((a) => a.login), ["carol"]);
});

test("commit with unknown timestamp after approval -> UNKNOWN, not PASS", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z")],
    [{ commit: { committer: {}, author: {} } }],
  );
  assert.equal(r.result, "UNKNOWN");
});

test("parseArgs accepts --limit and rejects bad values", () => {
  const o = parseArgs(["acme/widgets", "--limit", "25"]);
  assert.equal(o.limit, 25);
  assert.throws(() => parseArgs(["acme/widgets", "--limit", "0"]), /positive integer/);
  assert.throws(() => parseArgs(["acme/widgets", "--limit", "x"]), /positive integer/);
});

test("client without token runs unauthenticated and sends no Authorization header", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(init.headers);
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ default_branch: "main" }) };
  };
  const client = createGitHubClient({ fetchImpl, delayMs: 0 });
  assert.equal(client.authenticated, false);
  await client.getRepo("acme", "widgets");
  assert.equal(seen[0].Authorization, undefined);

  const authed = createGitHubClient({ token: "t", fetchImpl, delayMs: 0 });
  assert.equal(authed.authenticated, true);
  await authed.getRepo("acme", "widgets");
  assert.equal(seen[1].Authorization, "Bearer t");
});

test("rate limit stops with guidance instead of partial results", async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    headers: { get: (k) => (k.toLowerCase() === "x-ratelimit-remaining" ? "0" : null) },
    json: async () => ({}),
  });
  const client = createGitHubClient({ fetchImpl, delayMs: 0 });
  await assert.rejects(() => client.getRepo("acme", "widgets"), /rate limit/i);
});

test("auditRepo end-to-end with a stubbed GitHub API", async () => {
  const merged = {
    number: 7,
    title: "Fix payment retry",
    user: user("alice"),
    merged_at: "2026-12-05T12:00:00Z",
    html_url: "https://github.com/acme/widgets/pull/7",
    head: { sha: "sha@2026-12-05T11:00:00Z" },
  };
  const json = (body, headers = {}) => ({
    ok: true,
    status: 200,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
  });
  const fetchImpl = async (url) => {
    if (url.endsWith("/repos/acme/widgets")) return json({ default_branch: "main" });
    if (url.includes("/contents/")) return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
    if (url.includes("/pulls?")) return json([merged]);
    if (url.includes("/reviews")) return json([review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "sha@2026-12-05T09:00:00Z")]);
    if (url.includes("/commits")) return json([commit("2026-12-05T09:00:00Z"), commit("2026-12-05T11:00:00Z")]);
    throw new Error(`unexpected ${url}`);
  };
  const client = createGitHubClient({ token: "test-token", fetchImpl, delayMs: 0 });
  const report = await auditRepo(client, "acme/widgets", {}, Date.parse("2026-12-06T00:00:00Z"));
  assert.equal(report.summary.fail, 1);
  assert.equal(report.summary.fail_reasons.COMMIT_AFTER_APPROVAL, 1);
  assert.equal(report.pull_requests[0].commits_after_approval, 1);
  assert.equal(report.codeowners_present, false);
});

test("auditRepo --limit evaluates only the newest N and flags truncation", async () => {
  const mk = (n) => ({
    number: n,
    title: `PR ${n}`,
    user: user("alice"),
    merged_at: "2026-12-05T12:00:00Z",
    html_url: `https://github.com/acme/widgets/pull/${n}`,
    head: { sha: "sha@2026-12-05T09:00:00Z" },
  });
  const json = (body) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
  });
  const fetchImpl = async (url) => {
    if (url.endsWith("/repos/acme/widgets")) return json({ default_branch: "main" });
    if (url.includes("/contents/")) return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
    if (url.includes("/pulls?")) return json([mk(3), mk(2), mk(1)]);
    if (url.includes("/reviews")) return json([review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "sha@2026-12-05T09:00:00Z")]);
    if (url.includes("/commits")) return json([commit("2026-12-05T09:00:00Z")]);
    throw new Error(`unexpected ${url}`);
  };
  const client = createGitHubClient({ fetchImpl, delayMs: 0 });
  const report = await auditRepo(client, "acme/widgets", { limit: 2 }, Date.parse("2026-12-06T00:00:00Z"));
  assert.equal(report.summary.scanned, 2);
  assert.equal(report.truncated, true);
  assert.equal(report.total_merged_in_period, 3);
  assert.deepEqual(report.pull_requests.map((p) => p.number), [3, 2]);
});

// --- Content-identity checks (field-test fix, 2026-12-07) ---
// On facebook/react, PRs whose committer date was refreshed after approval
// (rebase / merge queue) were flagged COMMIT_AFTER_APPROVAL even though the
// approved commit is what merged. Identity (SHA/tree) now decides.

test("committer date refreshed after approval but head SHA is the approved commit -> PASS", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "40d6537d")],
    [commit("2026-12-05T11:00:00Z", { sha: "40d6537d", tree: "tree-A" })],
  );
  assert.equal(r.result, "PASS");
  assert.deepEqual(r.reasons, []);
  assert.equal(r.detail.contentMatch, "sha");
});

test("rebased head with identical tree (approved head still in list) -> PASS", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "a-original")],
    [
      commit("2026-12-05T09:00:00Z", { sha: "a-original", tree: "tree-A" }),
      commit("2026-12-05T11:00:00Z", { sha: "a-rebased", tree: "tree-A" }),
    ],
  );
  assert.equal(r.result, "PASS");
  assert.equal(r.detail.contentMatch, "tree");
});

test("rebased head with identical tree (approved head fetched via commitTrees) -> PASS", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "a-original")],
    [commit("2026-12-05T11:00:00Z", { sha: "a-rebased", tree: "tree-A" })],
    { commitTrees: { "a-original": "tree-A" } },
  );
  assert.equal(r.result, "PASS");
  assert.equal(r.detail.contentMatch, "tree");
});

test("genuinely new content after approval -> COMMIT_AFTER_APPROVAL", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "a-original")],
    [
      commit("2026-12-05T09:00:00Z", { sha: "a-original", tree: "tree-A" }),
      commit("2026-12-05T11:00:00Z", { sha: "b-new", tree: "tree-B" }),
    ],
  );
  assert.equal(r.result, "FAIL");
  assert.deepEqual(r.reasons, [REASONS.COMMIT_AFTER_APPROVAL]);
  assert.equal(r.detail.commitsAfterApproval, 1);
});

test("rebase plus new content counts only the new-content commit", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "a-original")],
    [
      commit("2026-12-05T09:00:00Z", { sha: "a-original", tree: "tree-A" }),
      commit("2026-12-05T10:30:00Z", { sha: "a-rebased", tree: "tree-A" }),
      commit("2026-12-05T11:00:00Z", { sha: "b-new", tree: "tree-B" }),
    ],
  );
  assert.equal(r.result, "FAIL");
  assert.deepEqual(r.reasons, [REASONS.COMMIT_AFTER_APPROVAL]);
  assert.equal(r.detail.commitsAfterApproval, 1);
});

test("unapproved head created before approval but pushed after (old date) -> FAIL by identity", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "a-original")],
    [
      commit("2026-12-05T09:00:00Z", { sha: "a-original", tree: "tree-A" }),
      commit("2026-12-05T09:30:00Z", { sha: "b-new", tree: "tree-B" }),
    ],
  );
  assert.equal(r.result, "FAIL");
  assert.deepEqual(r.reasons, [REASONS.COMMIT_AFTER_APPROVAL]);
  assert.equal(r.detail.commitsAfterApproval, 1);
});

test("missing tree data for the approved head -> UNKNOWN, not PASS or FAIL", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "gone-sha")],
    [commit("2026-12-05T11:00:00Z", { sha: "b-new", tree: "tree-B" })],
  );
  assert.equal(r.result, "UNKNOWN");
  assert.deepEqual(r.reasons, []);
});

test("approval without commit_id -> UNKNOWN when content cannot be verified", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z")],
    [commit("2026-12-05T09:00:00Z")],
  );
  assert.equal(r.result, "UNKNOWN");
});

test("head_sha not present in the commit list -> UNKNOWN", () => {
  const r = evaluatePullRequest(
    pr({ head_sha: "not-in-list" }),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "a-original")],
    [commit("2026-12-05T09:00:00Z", { sha: "a-original", tree: "tree-A" })],
  );
  assert.equal(r.result, "UNKNOWN");
});

test("empty commit list with an approval -> UNKNOWN, never a guessed PASS", () => {
  const r = evaluatePullRequest(
    pr(),
    [review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "a-original")],
    [],
  );
  assert.equal(r.result, "UNKNOWN");
});

test("client getCommit fetches a single commit by SHA", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ sha: "a-original", commit: { tree: { sha: "tree-A" } } }),
    };
  };
  const client = createGitHubClient({ fetchImpl, delayMs: 0 });
  const c = await client.getCommit("acme", "widgets", "a-original");
  assert.equal(c.commit.tree.sha, "tree-A");
  assert.match(seen[0], /\/repos\/acme\/widgets\/commits\/a-original$/);
});

test("auditRepo resolves a rebased-away approved head via one getCommit fetch -> PASS", async () => {
  const merged = {
    number: 9,
    title: "Rebased change",
    user: user("alice"),
    merged_at: "2026-12-05T12:00:00Z",
    html_url: "https://github.com/acme/widgets/pull/9",
    head: { sha: "a-rebased" },
  };
  const json = (body) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
  });
  let commitFetches = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith("/repos/acme/widgets")) return json({ default_branch: "main" });
    if (url.includes("/contents/")) return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
    if (url.includes("/pulls?")) return json([merged]);
    if (url.includes("/reviews")) return json([review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "a-original")]);
    if (url.includes("/pulls/9/commits")) return json([commit("2026-12-05T11:00:00Z", { sha: "a-rebased", tree: "tree-A" })]);
    if (url.endsWith("/commits/a-original")) {
      commitFetches += 1;
      return json({ sha: "a-original", commit: { tree: { sha: "tree-A" } } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const client = createGitHubClient({ fetchImpl, delayMs: 0 });
  const report = await auditRepo(client, "acme/widgets", {}, Date.parse("2026-12-06T00:00:00Z"));
  assert.equal(report.summary.pass, 1);
  assert.equal(report.summary.fail, 0);
  assert.equal(commitFetches, 1);
});

test("auditRepo with unresolvable approved-head tree -> UNKNOWN", async () => {
  const merged = {
    number: 9,
    title: "Rebased change",
    user: user("alice"),
    merged_at: "2026-12-05T12:00:00Z",
    html_url: "https://github.com/acme/widgets/pull/9",
    head: { sha: "a-rebased" },
  };
  const json = (body) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
  });
  const fetchImpl = async (url) => {
    if (url.endsWith("/repos/acme/widgets")) return json({ default_branch: "main" });
    if (url.includes("/contents/")) return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
    if (url.includes("/pulls?")) return json([merged]);
    if (url.includes("/reviews")) return json([review("bob", "APPROVED", "2026-12-05T10:00:00Z", "User", "a-original")]);
    if (url.includes("/pulls/9/commits")) return json([commit("2026-12-05T11:00:00Z", { sha: "a-rebased", tree: "tree-A" })]);
    if (url.endsWith("/commits/a-original")) return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
    throw new Error(`unexpected ${url}`);
  };
  const client = createGitHubClient({ fetchImpl, delayMs: 0 });
  const report = await auditRepo(client, "acme/widgets", {}, Date.parse("2026-12-06T00:00:00Z"));
  assert.equal(report.summary.unknown, 1);
  assert.equal(report.summary.pass, 0);
  assert.equal(report.summary.fail, 0);
});
