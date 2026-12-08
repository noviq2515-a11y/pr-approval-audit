// Minimal GitHub REST client (spec §4). Serial requests, full pagination,
// hard stop with guidance on rate limits. Only PR numbers, authors,
// approvers and timestamps are fetched — never diffs or code.

export class RateLimitError extends Error {}
export class GitHubError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function nextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const m = part.match(/<([^>]+)>;\s*rel="next"/);
    if (m) return m[1];
  }
  return null;
}

export function createGitHubClient({
  token,
  fetchImpl = globalThis.fetch,
  delayMs = 100,
  baseUrl = "https://api.github.com",
} = {}) {
  if (typeof fetchImpl !== "function") throw new GitHubError("fetch is unavailable; Node >= 18 required.");
  // Token is optional: without one the client runs unauthenticated (public
  // repos only, 60 req/hour). The CLI prints a clear warning in that mode.
  const authenticated = typeof token === "string" && token.length > 0;

  async function request(url) {
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "pr-approval-audit",
    };
    if (authenticated) headers.Authorization = `Bearer ${token}`;
    const res = await fetchImpl(url, { headers });
    const remaining = res.headers?.get?.("x-ratelimit-remaining");
    if ((res.status === 403 || res.status === 429) && (remaining === "0" || res.headers?.get?.("retry-after"))) {
      throw new RateLimitError(
        "GitHub rate limit reached. Narrow the period with --since/--until (or set a read-only GITHUB_TOKEN: 5,000 req/hour instead of 60) and re-run; partial results are not reported as complete.",
      );
    }
    if (!res.ok) throw new GitHubError(`GitHub API ${res.status} for ${url}`);
    return res;
  }

  async function paginate(firstUrl, maxPages = 50) {
    const items = [];
    let url = firstUrl;
    for (let page = 0; url && page < maxPages; page += 1) {
      const res = await request(url);
      const body = await res.json();
      if (!Array.isArray(body)) throw new GitHubError(`Unexpected response for ${url}`);
      items.push(...body);
      url = nextLink(res.headers?.get?.("link"));
      if (url && delayMs > 0) await sleep(delayMs);
    }
    return items;
  }

  return {
    authenticated,

    async getRepo(owner, repo) {
      const res = await request(`${baseUrl}/repos/${owner}/${repo}`);
      return res.json();
    },

    async hasCodeowners(owner, repo) {
      const paths = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"];
      for (const p of paths) {
        try {
          await request(`${baseUrl}/repos/${owner}/${repo}/contents/${p}`);
          return true;
        } catch (err) {
          if (err instanceof RateLimitError) throw err;
          // 404 (or other) on one candidate path: try the next.
        }
      }
      return false;
    },

    // Merged PRs into `base` whose merged_at falls in [sinceMs, untilMs].
    async listMergedPullRequests(owner, repo, { base, sinceMs, untilMs }) {
      const first = `${baseUrl}/repos/${owner}/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=created&direction=desc&per_page=100`;
      const all = await paginate(first);
      return all.filter((pr) => {
        if (!pr.merged_at) return false;
        const t = Date.parse(pr.merged_at);
        return t >= sinceMs && t <= untilMs;
      });
    },

    async listReviews(owner, repo, number) {
      return paginate(`${baseUrl}/repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`);
    },

    async listCommits(owner, repo, number) {
      return paginate(`${baseUrl}/repos/${owner}/${repo}/pulls/${number}/commits?per_page=100`);
    },

    // Single commit by SHA. Used only to resolve the tree of an approved
    // head that a rebase/amend removed from the PR commit list, so the
    // content-identity check can compare trees (see evaluate.mjs).
    async getCommit(owner, repo, sha) {
      const res = await request(`${baseUrl}/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}`);
      return res.json();
    },
  };
}
