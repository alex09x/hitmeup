/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The GitHub client of the machine: base branch rules, PRs, check state of a
// commit, branch delete. The token is the machine's own gh login, read at
// each call (`gh auth token`); it is never stored, written or sent anywhere
// but to the GitHub API base.

export class GithubError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GithubError";
  }
}

export interface GithubOptions {
  /** `owner/name`. */
  repo: string;
  /** API base; default https://api.github.com. */
  apiBase?: string;
  /** The gh program; default `gh`. */
  gh?: string;
}

export interface BranchRules {
  protected: boolean;
  requiredChecks: string[];
  requiredPullRequest: boolean;
}

export interface PullRequest {
  number: number;
  url: string;
  head: string;
  base: string;
  headSha: string;
}

export interface GithubIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
}

/** The stored validator is opaque: a JSON list of the ETags of the pages. */
function parseEtags(s: string | undefined): string[] {
  if (!s) return [];
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : "")) : [];
  } catch {
    return [];
  }
}

export interface IssuesOptions {
  /** The `etag` of the last poll; an unchanged list (every page) answers not-modified. */
  etag?: string | undefined;
  /** Only issues updated at or after this ISO time. */
  since?: string | undefined;
}

export interface IssuesPoll {
  notModified: boolean;
  /** Opaque validator (the ETags of all pages) to keep for the next poll. */
  etag?: string | undefined;
  issues: GithubIssue[];
}

interface IssueJson {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  user?: { login?: string } | null;
  pull_request?: unknown;
}

export type PullState = "open" | "merged" | "closed";

export type CheckState =
  | { state: "pending"; failing: string[] }
  | { state: "green"; failing: string[] }
  | { state: "red"; failing: string[] };

const TIMEOUT_MS = 30_000;
const PER_PAGE = 100;
const MAX_PAGES = 100;
const OK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/** The machine's gh login, read now. */
export async function ghToken(gh = "gh"): Promise<string> {
  const fail = (why: string): GithubError =>
    new GithubError(`no GitHub login on this machine: ${why} (run \`gh auth login\`)`);
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([gh, "auth", "token"], { stdout: "pipe", stderr: "pipe" });
  } catch {
    throw fail(`cannot run ${gh}`);
  }
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const token = out.trim();
  if (code !== 0 || token === "") throw fail(err.trim().split("\n")[0] || `${gh} gave no token`);
  return token;
}

interface PullJson {
  number: number;
  html_url: string;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  head: { ref: string; sha: string };
  base: { ref: string };
}

function toPull(p: PullJson): PullRequest {
  return {
    number: p.number,
    url: p.html_url,
    head: p.head.ref,
    base: p.base.ref,
    headSha: p.head.sha,
  };
}

function stateOf(p: PullJson): PullState {
  if (p.merged === true || (p.merged_at ?? null) !== null) return "merged";
  return p.state === "open" ? "open" : "closed";
}

interface Rules {
  required_status_checks?: { contexts?: string[]; checks?: { context: string }[] } | null;
  required_pull_request_reviews?: unknown;
}

interface RuleJson {
  type: string;
  parameters?: { required_status_checks?: { context: string }[] };
}

interface RunsJson {
  check_runs?: { name: string; status: string; conclusion: string | null }[];
}
interface StatusJson {
  statuses?: { context: string; state: string }[];
}

export function github(opts: GithubOptions) {
  const base = (opts.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const repo = opts.repo;

  async function call(
    method: string,
    path: string,
    body?: unknown,
    okStatuses: number[] = [],
    extra: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown; headers: Headers; text: string }> {
    const token = await ghToken(opts.gh);
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "hitmeup-machine",
      ...extra,
    };
    const init: RequestInit = {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, init);
    } catch (e) {
      throw new GithubError(`GitHub is unreachable: ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await res.text();
    let json: unknown = null;
    if (text !== "") {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok && !okStatuses.includes(res.status)) {
      const m = (json as { message?: string } | null)?.message ?? res.statusText;
      const limited =
        res.status === 429 ||
        (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
      if (limited) {
        const reset = Number(res.headers.get("x-ratelimit-reset"));
        const when = reset > 0 ? `, resets at ${new Date(reset * 1000).toISOString()}` : "";
        throw new GithubError(
          `GitHub ${method} ${path}: ${res.status} rate limit reached${when}`,
          res.status,
        );
      }
      throw new GithubError(`GitHub ${method} ${path}: ${res.status} ${m}`, res.status);
    }
    return { status: res.status, json, headers: res.headers, text };
  }

  const enc = encodeURIComponent;

  return {
    /** A raw call with the machine's login, for the modules that add to this client (github-group.ts). */
    request: call,

    /** Required status checks and the required-PR rule of a branch. */
    async branchRules(branch: string): Promise<BranchRules> {
      // Classic protection and the rulesets that apply to the branch, together.
      const names = new Set<string>();
      let isProtected = false;
      let requiredPullRequest = false;
      const prot = await call(
        "GET",
        `/repos/${repo}/branches/${enc(branch)}/protection`,
        undefined,
        [404],
      );
      if (prot.status !== 404) {
        const j = prot.json as Rules;
        isProtected = true;
        for (const c of j.required_status_checks?.contexts ?? []) names.add(c);
        for (const c of j.required_status_checks?.checks ?? []) names.add(c.context);
        requiredPullRequest = j.required_pull_request_reviews != null;
      }
      const eff = await call(
        "GET",
        `/repos/${repo}/rules/branches/${enc(branch)}?per_page=100`,
        undefined,
        [404],
      );
      if (eff.status !== 404 && Array.isArray(eff.json)) {
        for (const r of eff.json as RuleJson[]) {
          if (r.type === "required_status_checks") {
            isProtected = true;
            for (const c of r.parameters?.required_status_checks ?? []) names.add(c.context);
          } else if (r.type === "pull_request") {
            isProtected = true;
            requiredPullRequest = true;
          }
        }
      }
      return { protected: isProtected, requiredChecks: [...names], requiredPullRequest };
    },

    /**
     * Open issues of the repository (pull requests dropped). With the ETag of
     * the last poll an unchanged list answers not-modified, which costs no
     * rate limit. A rate-limit answer is an error, never retried here.
     */
    async issues(o: IssuesOptions = {}): Promise<IssuesPoll> {
      const out: GithubIssue[] = [];
      // One ETag per page: page 1 unchanged says nothing about page 2.
      const prev = parseEtags(o.etag);
      const etags: string[] = [];
      let changed = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const since = o.since ? `&since=${enc(o.since)}` : "";
        const known = prev[page - 1];
        const extra: Record<string, string> = {};
        if (known) extra["if-none-match"] = known;
        const r = await call(
          "GET",
          `/repos/${repo}/issues?state=open&per_page=${PER_PAGE}&page=${page}${since}`,
          undefined,
          [304],
          extra,
        );
        if (r.status === 304 && known) {
          etags.push(known);
          // Unchanged page: as full as before, so the next one exists only if we stored it.
          if (page >= prev.length) break;
          continue;
        }
        changed = true;
        etags.push(r.headers.get("etag") ?? "");
        const list = Array.isArray(r.json) ? (r.json as IssueJson[]) : [];
        for (const i of list) {
          if (i.pull_request != null) continue;
          out.push({
            number: i.number,
            title: i.title,
            body: i.body ?? "",
            url: i.html_url,
            author: i.user?.login ?? "",
          });
        }
        if (list.length < PER_PAGE) break;
      }
      if (!changed && etags.length === prev.length) {
        return { notModified: true, etag: o.etag, issues: [] };
      }
      return { notModified: false, etag: JSON.stringify(etags), issues: out };
    },

    /** The open PR whose head is this branch, if any. */
    async findOpenPull(head: string): Promise<PullRequest | undefined> {
      const owner = repo.split("/")[0] ?? "";
      const r = await call(
        "GET",
        `/repos/${repo}/pulls?state=open&head=${enc(`${owner}:${head}`)}&per_page=100`,
      );
      const list = r.json as PullJson[];
      const found = list.find((p) => p.head.ref === head);
      return found ? toPull(found) : undefined;
    },

    /** Every PR (open, merged or closed) whose head is this branch, with what became of it. */
    async findPulls(head: string): Promise<(PullRequest & { state: PullState })[]> {
      const owner = repo.split("/")[0] ?? "";
      const r = await call(
        "GET",
        `/repos/${repo}/pulls?state=all&head=${enc(`${owner}:${head}`)}&per_page=100`,
      );
      return (r.json as PullJson[])
        .filter((p) => p.head.ref === head)
        .map((p) => ({ ...toPull(p), state: stateOf(p) }));
    },

    async openPull(a: {
      head: string;
      base: string;
      title: string;
      body?: string;
    }): Promise<PullRequest> {
      const r = await call("POST", `/repos/${repo}/pulls`, {
        head: a.head,
        base: a.base,
        title: a.title,
        body: a.body ?? "",
      });
      return toPull(r.json as PullJson);
    },

    /** What became of PR `number`, and the branch it targets now (a PR can be retargeted). */
    async pullState(number: number): Promise<{ state: PullState; base: string }> {
      const r = await call("GET", `/repos/${repo}/pulls/${number}`);
      const p = r.json as PullJson;
      return { state: stateOf(p), base: p.base.ref };
    },

    /**
     * Check runs and commit statuses of one commit, together. With `required`
     * (the base branch's required check names, when it has any) only those
     * count, and one that is not reported yet is still pending.
     */
    async checkState(sha: string, required: string[] = []): Promise<CheckState> {
      const failing: string[] = [];
      let pending = false;
      let seen = 0;
      const names = new Set<string>();
      const counts = (name: string) => {
        names.add(name);
        return required.length === 0 || required.includes(name);
      };
      for (let page = 1; page <= MAX_PAGES; page++) {
        const r = await call(
          "GET",
          `/repos/${repo}/commits/${enc(sha)}/check-runs?per_page=${PER_PAGE}&page=${page}`,
        );
        const list = (r.json as RunsJson).check_runs ?? [];
        for (const c of list) {
          if (!counts(c.name)) continue;
          seen++;
          if (c.status !== "completed") pending = true;
          else if (!OK_CONCLUSIONS.has(c.conclusion ?? "")) failing.push(c.name);
        }
        if (list.length < PER_PAGE) break;
      }
      for (let page = 1; page <= MAX_PAGES; page++) {
        const r = await call(
          "GET",
          `/repos/${repo}/commits/${enc(sha)}/status?per_page=${PER_PAGE}&page=${page}`,
        );
        const list = (r.json as StatusJson).statuses ?? [];
        for (const s of list) {
          if (!counts(s.context)) continue;
          seen++;
          if (s.state === "pending") pending = true;
          else if (s.state !== "success") failing.push(s.context);
        }
        if (list.length < PER_PAGE) break;
      }
      if (failing.length > 0) return { state: "red", failing };
      if (required.some((r) => !names.has(r))) return { state: "pending", failing };
      if (pending || seen === 0) return { state: "pending", failing };
      return { state: "green", failing };
    },

    /** The names of every check run and commit status a commit has reported so far. */
    async checkNames(sha: string): Promise<string[]> {
      const names = new Set<string>();
      for (let page = 1; page <= MAX_PAGES; page++) {
        const r = await call(
          "GET",
          `/repos/${repo}/commits/${enc(sha)}/check-runs?per_page=${PER_PAGE}&page=${page}`,
        );
        const list = (r.json as RunsJson).check_runs ?? [];
        for (const c of list) names.add(c.name);
        if (list.length < PER_PAGE) break;
      }
      for (let page = 1; page <= MAX_PAGES; page++) {
        const r = await call(
          "GET",
          `/repos/${repo}/commits/${enc(sha)}/status?per_page=${PER_PAGE}&page=${page}`,
        );
        const list = (r.json as StatusJson).statuses ?? [];
        for (const s of list) names.add(s.context);
        if (list.length < PER_PAGE) break;
      }
      return [...names];
    },

    /** Delete a branch; a branch that is already gone is not an error. */
    async deleteBranch(branch: string): Promise<void> {
      try {
        await call(
          "DELETE",
          `/repos/${repo}/git/refs/heads/${branch.split("/").map(enc).join("/")}`,
          undefined,
          [404],
        );
      } catch (e) {
        // GitHub answers 422 "Reference does not exist" for a missing ref;
        // any other 422 (for example the default branch) is a real failure.
        if (e instanceof GithubError && e.status === 422 && /does not exist/i.test(e.message))
          return;
        throw e;
      }
    },
  };
}

export type Github = ReturnType<typeof github>;
