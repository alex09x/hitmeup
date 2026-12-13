/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fake GitHub API (Bun) paired with a bare git repository as the remote.
// Scriptable: rules, check runs, commit statuses, PR close. A PR is merged
// when its head commit is an ancestor of the base branch head in the bare
// repository (a fast-forward push of the head to the base), as on GitHub.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerActions, type FakeActions, newActions } from "./fake-github-actions.ts";

export { fakeGh } from "./fake-gh.ts";

export interface FakeRules {
  contexts: string[];
  requirePullRequest: boolean;
}

export interface FakeRun {
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
}

export interface FakeStatus {
  context: string;
  state: "pending" | "success" | "failure" | "error";
}

interface FakePull {
  number: number;
  head: string;
  base: string;
  title: string;
  closed: boolean;
  /** Head commit when the PR was merged; a merged PR stays merged. */
  mergedSha?: string;
}

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  author: string;
  /** A pull request, which GitHub's issues list mixes in. */
  pull: boolean;
  closed: boolean;
  updatedAt: string;
}

export interface FakeGithub {
  /** `owner/name` the server answers for. */
  repo: string;
  apiBase: string;
  /** Path of the bare repository (the remote). */
  remote: string;
  /** Tokens seen in Authorization headers. */
  tokens: string[];
  pulls: FakePull[];
  /** Every request in the order it came, and the merges and closes of `mergePull` / `closePull`; a test may add its own marks. */
  log: string[];
  /** `answered` runs right after an answer is built and before it is sent: a test puts a merge exactly there. */
  hooks: {
    answered?: (request: string) => void;
    rules?: (branch: string) => Response | undefined;
    /** The check runs of a commit `setRuns` gave none (a test decides them from the commit itself). */
    runs?: (sha: string) => FakeRun[] | undefined;
  };
  /** The repository owner (the part of `repo` before the slash). */
  owner: string;
  issues: FakeIssue[];
  /** Requests the issues endpoint answered with 304. */
  notModified: number;
  /** Answer the issues endpoint with a rate-limit 403 until cleared. */
  rateLimit: boolean;
  /** How many more PR reopens (PATCH state open) are answered with 503 before they work. */
  reopenUnavailable: number;
  /** Add an issue (or, with pull: true, a pull request in the issues list). */
  addIssue(a: {
    title: string;
    body?: string;
    author?: string;
    pull?: boolean;
    updatedAt?: string;
  }): FakeIssue;
  closeIssue(number: number): void;
  /** Change an issue's text; its ETag changes. */
  editIssue(number: number, patch: { title?: string; body?: string }): void;
  setRules(branch: string, rules: FakeRules | null): void;
  /** Rules a ruleset applies to a branch (not classic protection). */
  setRuleset(branch: string, rules: FakeRules | null): void;
  setRuns(sha: string, runs: FakeRun[]): void;
  setStatuses(sha: string, statuses: FakeStatus[]): void;
  closePull(number: number): void;
  /** A person merges the PR: a merge commit, or a squash that does not contain the PR's own commit. */
  mergePull(number: number, how?: "merge" | "squash"): void;
  /** Workflow runs, jobs, tags and commit comparisons (GitHub Actions). */
  actions: FakeActions;
  stop(): void;
}

export function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

export function startFakeGithub(repo = "acme/widgets"): FakeGithub {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  const remote = join(dir, "remote.git");
  git(dir, "init", "--bare", "-b", "main", remote);
  const rules = new Map<string, FakeRules>();
  const rulesets = new Map<string, FakeRules>();
  const page = <T>(list: T[], url: URL): T[] => {
    const per = Number(url.searchParams.get("per_page") ?? 30);
    const n = Number(url.searchParams.get("page") ?? 1);
    return list.slice((n - 1) * per, n * per);
  };
  const runs = new Map<string, FakeRun[]>();
  const statuses = new Map<string, FakeStatus[]>();
  const pulls: FakePull[] = [];
  const tokens: string[] = [];
  const log: string[] = [];
  const hooks: FakeGithub["hooks"] = {};
  const owner = repo.split("/")[0] ?? "";
  const issues: FakeIssue[] = [];
  const state = { notModified: 0, rateLimit: false, reopenUnavailable: 0 };
  const actions = newActions();

  const rev = (ref: string): string | undefined => {
    const p = Bun.spawnSync(["git", "rev-parse", "--verify", "-q", `refs/heads/${ref}`], {
      cwd: remote,
    });
    return p.exitCode === 0 ? p.stdout.toString().trim() : undefined;
  };
  const merged = (p: FakePull): boolean => {
    if (p.mergedSha) return true;
    const h = rev(p.head);
    const b = rev(p.base);
    if (!h || !b) return false;
    const ok =
      Bun.spawnSync(["git", "merge-base", "--is-ancestor", h, b], { cwd: remote }).exitCode === 0;
    if (ok) p.mergedSha = h;
    return ok;
  };

  let origin = "";
  const json = (v: unknown, status = 200): Response =>
    new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

  const pullJson = (p: FakePull) => {
    const m = merged(p);
    return {
      number: p.number,
      // The address people open, as GitHub's (https); the API itself answers on `origin`.
      html_url: `https://github.com/${repo}/pull/${p.number}`,
      state: p.closed || m ? "closed" : "open",
      merged: m,
      merged_at: m ? new Date().toISOString() : null,
      head: { ref: p.head, sha: p.mergedSha ?? rev(p.head) ?? "" },
      base: { ref: p.base },
    };
  };

  const answer = async (req: Request): Promise<Response> => {
    const auth = req.headers.get("authorization") ?? "";
    tokens.push(auth.replace(/^Bearer /, ""));
    const url = new URL(req.url);
    // A merge is noticed before anything can delete or move the head.
    for (const p of pulls) merged(p);
    const prefix = `/repos/${repo}`;
    // The signed address a job log is downloaded from: no login, not under the repository.
    const dl = url.pathname.match(/^\/_logs\/(\d+)$/);
    if (dl) {
      const text = actions.logs.get(Number(dl[1]));
      return text === undefined ? json({ message: "Not Found" }, 404) : new Response(text);
    }
    if (!url.pathname.startsWith(`${prefix}/`)) return json({ message: "Not Found" }, 404);
    const path = decodeURIComponent(url.pathname.slice(prefix.length));
    const at = (method: string, re: RegExp): RegExpMatchArray | null =>
      req.method === method ? path.match(re) : null;
    const act = answerActions(actions, repo, origin, req.method, path, url, json);
    if (act) return act;

    const prot = at("GET", /^\/branches\/(.+)\/protection$/);
    if (prot) {
      const r = rules.get(prot[1] ?? "");
      if (!r) return json({ message: "Branch not protected" }, 404);
      return json({
        required_status_checks: {
          contexts: r.contexts,
          checks: r.contexts.map((context) => ({ context })),
        },
        required_pull_request_reviews: r.requirePullRequest
          ? { required_approving_review_count: 0 }
          : undefined,
      });
    }
    const rs = at("GET", /^\/rules\/branches\/(.+)$/);
    if (rs) {
      const override = hooks.rules?.(rs[1] ?? "");
      if (override !== undefined) return override;
      const r = rulesets.get(rs[1] ?? "");
      if (!r) return json([]);
      const list: unknown[] = [];
      if (r.contexts.length > 0)
        list.push({
          type: "required_status_checks",
          parameters: { required_status_checks: r.contexts.map((context) => ({ context })) },
        });
      if (r.requirePullRequest) list.push({ type: "pull_request", parameters: {} });
      return json(page(list, url));
    }
    if (req.method === "GET" && path === "/pulls") {
      const head = (url.searchParams.get("head") ?? "").split(":").pop();
      const state = url.searchParams.get("state") ?? "open";
      const list = pulls
        .map(pullJson)
        .filter((p) => (state === "all" || p.state === state) && p.head.ref === head);
      return json(list);
    }
    if (req.method === "POST" && path === "/pulls") {
      const b = (await req.json()) as { head: string; base: string; title: string };
      if (!rev(b.head)) return json({ message: "Validation Failed: head not found" }, 422);
      if (pulls.some((p) => p.head === b.head && !p.closed && !merged(p)))
        return json({ message: "A pull request already exists" }, 422);
      const p: FakePull = {
        number: pulls.length + 1,
        head: b.head,
        base: b.base,
        title: b.title,
        closed: false,
      };
      pulls.push(p);
      return json(pullJson(p), 201);
    }
    const one = at("GET", /^\/pulls\/(\d+)$/) ?? at("PATCH", /^\/pulls\/(\d+)$/);
    if (one) {
      const p = pulls[Number(one[1]) - 1];
      if (!p) return json({ message: "Not Found" }, 404);
      // PATCH state: a closed PR reopens only while its head branch is there and it is not merged.
      const want = req.method === "PATCH" ? ((await req.json()) as { state?: string }).state : "";
      if (want === "open" && state.reopenUnavailable > 0) {
        state.reopenUnavailable--;
        return json({ message: "Service Unavailable" }, 503);
      }
      if (want === "open" && (merged(p) || !rev(p.head)))
        return json({ message: "Validation Failed: state cannot be changed" }, 422);
      if (want === "open" || want === "closed") p.closed = want === "closed";
      if (want) log.push(`-- pull ${p.number} ${want}`);
      return json(pullJson(p));
    }
    if (req.method === "GET" && path === "/issues") {
      if (state.rateLimit)
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "2000000000",
          },
        });
      const want = url.searchParams.get("state") ?? "open";
      const since = url.searchParams.get("since") ?? "";
      const list = issues
        .filter((i) => (want === "all" || (want === "open") === !i.closed) && i.updatedAt >= since)
        .map((i) => ({
          number: i.number,
          title: i.title,
          body: i.body,
          html_url: `https://github.com/${repo}/${i.pull ? "pull" : "issues"}/${i.number}`,
          state: i.closed ? "closed" : "open",
          user: { login: i.author },
          ...(i.pull ? { pull_request: { url: `${origin}${prefix}/pulls/${i.number}` } } : {}),
        }));
      // Like GitHub, every page has its own ETag: it follows that page's content.
      const body = JSON.stringify(page(list, url));
      const etag = `W/"issues-${url.searchParams.get("page") ?? "1"}-${Bun.hash(`${since}|${want}|${body}`).toString(36)}"`;
      if (req.headers.get("if-none-match") === etag) {
        state.notModified++;
        return new Response(null, { status: 304, headers: { etag } });
      }
      return new Response(body, {
        headers: { "content-type": "application/json", etag },
      });
    }
    const cr = at("GET", /^\/commits\/([0-9a-f]+)\/check-runs$/);
    if (cr) {
      const list = runs.get(cr[1] ?? "") ?? hooks.runs?.(cr[1] ?? "") ?? [];
      return json({ total_count: list.length, check_runs: page(list, url) });
    }
    const st = at("GET", /^\/commits\/([0-9a-f]+)\/status$/);
    if (st) {
      const list = statuses.get(st[1] ?? "") ?? [];
      return json({ state: "pending", statuses: page(list, url) });
    }
    const del = at("DELETE", /^\/git\/refs\/heads\/(.+)$/);
    if (del) {
      const name = del[1] ?? "";
      if (name === "main") return json({ message: "Cannot delete the default branch" }, 422);
      if (!rev(name)) return json({ message: "Reference does not exist" }, 422);
      git(remote, "update-ref", "-d", `refs/heads/${name}`);
      return new Response(null, { status: 204 });
    }
    return json({ message: "Not Found" }, 404);
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const request = `${req.method} ${url.pathname}${url.search}`;
      log.push(request);
      const res = await answer(req).catch((e: Error) => json({ message: e.message }, 500));
      // The answer is built: whatever the hook does is seen from the next request on.
      hooks.answered?.(request);
      return res;
    },
  });
  origin = `http://127.0.0.1:${server.port}`;

  return {
    repo,
    apiBase: origin,
    remote,
    tokens,
    pulls,
    log,
    hooks,
    owner,
    issues,
    actions,
    get notModified() {
      return state.notModified;
    },
    get rateLimit() {
      return state.rateLimit;
    },
    set rateLimit(v: boolean) {
      state.rateLimit = v;
    },
    get reopenUnavailable() {
      return state.reopenUnavailable;
    },
    set reopenUnavailable(v: number) {
      state.reopenUnavailable = v;
    },
    addIssue: (a) => {
      const i: FakeIssue = {
        number: issues.length + 1,
        title: a.title,
        body: a.body ?? "",
        author: a.author ?? owner,
        pull: a.pull ?? false,
        closed: false,
        updatedAt: a.updatedAt ?? new Date().toISOString(),
      };
      issues.push(i);
      return i;
    },
    closeIssue: (n) => {
      const i = issues[n - 1];
      if (i) i.closed = true;
    },
    editIssue: (n, patch) => {
      const i = issues[n - 1];
      if (i) Object.assign(i, patch);
    },
    setRules: (branch, r) => {
      if (r) rules.set(branch, r);
      else rules.delete(branch);
    },
    setRuleset: (branch, r) => {
      if (r) rulesets.set(branch, r);
      else rulesets.delete(branch);
    },
    setRuns: (sha, list) => void runs.set(sha, list),
    setStatuses: (sha, list) => void statuses.set(sha, list),
    closePull: (n) => {
      const p = pulls[n - 1];
      if (p) p.closed = true;
      log.push(`-- closePull ${n}`);
    },
    mergePull: (n, how = "merge") => {
      const p = pulls[n - 1];
      const [h, b] = [p && rev(p.head), p && rev(p.base)];
      if (!p || !h || !b) throw new Error(`no pull request ${n} to merge`);
      // GitHub's own commit: its parents are the base (and, for a merge commit, the PR head).
      const parents = how === "merge" ? ["-p", b, "-p", h] : ["-p", b];
      const sha = git(
        remote,
        ...["-c", "user.name=GitHub", "-c", "user.email=noreply@github.com"],
        ...["commit-tree", `${h}^{tree}`, ...parents, "-m", `Merge pull request #${n}`],
      );
      git(remote, "update-ref", `refs/heads/${p.base}`, sha, b);
      p.mergedSha = h;
      log.push(`-- mergePull ${n} (${how}): head ${h.slice(0, 8)} into base ${b.slice(0, 8)}`);
    },
    stop: () => {
      void server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
