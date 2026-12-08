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
  ): Promise<{ status: number; json: unknown }> {
    const token = await ghToken(opts.gh);
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "hitmeup-machine",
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
      throw new GithubError(`GitHub ${method} ${path}: ${res.status} ${m}`, res.status);
    }
    return { status: res.status, json };
  }

  const enc = encodeURIComponent;

  return {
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

    async pullState(number: number): Promise<PullState> {
      const r = await call("GET", `/repos/${repo}/pulls/${number}`);
      return stateOf(r.json as PullJson);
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
