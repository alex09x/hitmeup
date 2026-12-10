/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the CI watcher asks of GitHub Actions (no Rust counterpart): the
// workflow runs of a branch and of tags, the jobs of a run, a bounded excerpt
// of a failed job's log, a rerun of only the failed jobs, and the order of two
// commits (to tell the first red from the last green). Errors are the
// client's own GithubError.

import { type Github, GithubError } from "./github.ts";

const enc = encodeURIComponent;
const PER_PAGE = 100;
/** At most this many pages of a listing are read. */
const MAX_PAGES = 10;
/** The log of a job is read at most this far; only its end is kept. */
const LOG_READ_MAX = 4 * 1024 * 1024;
/** The default size of a log excerpt, in characters. */
export const LOG_EXCERPT_MAX = 4_000;
const BAD = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);

export interface WorkflowRun {
  id: number;
  /** The workflow's name (two workflows may share it). */
  name: string;
  /** The workflow's id: what tells two workflows apart (0 when GitHub gave none). */
  workflowId: number;
  headSha: string;
  /** The branch or tag the run was made for. */
  ref: string;
  status: string;
  conclusion: string | null;
  url: string;
  event: string;
  /** ISO time the run was created. */
  createdAt: string;
  /** The attempt of the run: a rerun makes it one higher. */
  attempt: number;
}

export interface WorkflowJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
}

export interface FailedJob extends WorkflowJob {
  /** The end of the job's log (at most the asked size); empty when the log has no text. */
  excerpt: string;
}

/** Where commit `a` stands against commit `b`. */
export type CommitOrder = "same" | "before" | "after" | "diverged";

interface RunJson {
  id: number;
  name?: string | null;
  display_title?: string | null;
  head_sha: string;
  head_branch?: string | null;
  status: string | null;
  conclusion: string | null;
  html_url: string;
  event?: string;
  created_at?: string;
  run_attempt?: number;
  workflow_id?: number;
}

interface JobJson {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
}

function toRun(r: RunJson): WorkflowRun {
  return {
    id: r.id,
    name: r.name ?? r.display_title ?? "",
    workflowId: r.workflow_id ?? 0,
    headSha: r.head_sha,
    ref: r.head_branch ?? "",
    status: r.status ?? "",
    conclusion: r.conclusion,
    url: r.html_url,
    event: r.event ?? "",
    createdAt: r.created_at ?? "",
    attempt: r.run_attempt ?? 1,
  };
}

/** Whether a finished job or run did not succeed in a way that needs a look. */
export const isBadConclusion = (c: string | null): boolean => c !== null && BAD.has(c);

/** The last `max` characters of a stream, reading at most LOG_READ_MAX bytes of it. */
async function tailOf(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const dec = new TextDecoder();
  let text = "";
  let read = 0;
  try {
    while (read < LOG_READ_MAX) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.length;
      text += dec.decode(value, { stream: true });
      // Only the end is wanted: do not hold more than twice that.
      if (text.length > max * 2) text = text.slice(-max * 2);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return text.slice(-max).trim();
}

export function actionsGithub(g: Github, repo: string) {
  /** Pages of runs, newest first, until a short page or `maxPages`. */
  async function runs(query: string, maxPages = MAX_PAGES): Promise<WorkflowRun[]> {
    const out: WorkflowRun[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const r = await g.request(
        "GET",
        `/repos/${repo}/actions/runs?${query}&per_page=${PER_PAGE}&page=${page}`,
      );
      const list = (r.json as { workflow_runs?: RunJson[] } | null)?.workflow_runs;
      if (!Array.isArray(list)) break;
      out.push(...list.map(toRun));
      if (list.length < PER_PAGE) break;
    }
    return out;
  }

  /** The names of the repository's tags, paged. */
  async function tagNames(): Promise<Set<string>> {
    const names = new Set<string>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const t = await g.request("GET", `/repos/${repo}/tags?per_page=${PER_PAGE}&page=${page}`);
      const list = Array.isArray(t.json) ? (t.json as { name: string }[]) : [];
      for (const x of list) names.add(x.name);
      if (list.length < PER_PAGE) break;
    }
    return names;
  }

  async function jobs(runId: number, attempt?: number): Promise<WorkflowJob[]> {
    // Without an attempt: the jobs of the latest one; with it: that attempt's own jobs.
    const base =
      attempt === undefined
        ? `/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&`
        : `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?`;
    const out: WorkflowJob[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = await g.request("GET", `${base}per_page=${PER_PAGE}&page=${page}`);
      const list = (r.json as { jobs?: JobJson[] } | null)?.jobs ?? [];
      for (const j of list) {
        out.push({
          id: j.id,
          name: j.name,
          status: j.status,
          conclusion: j.conclusion,
          url: j.html_url,
        });
      }
      if (list.length < PER_PAGE) break;
    }
    return out;
  }

  /** The end of the log of one job, at most `max` characters. */
  async function jobLog(jobId: number, max = LOG_EXCERPT_MAX): Promise<string> {
    const path = `/repos/${repo}/actions/jobs/${jobId}/logs`;
    // GitHub answers with a redirect to a signed download address (which takes no login).
    const r = await g.request("GET", path, undefined, [302]);
    if (r.status !== 302) return r.text.slice(-max).trim();
    const to = r.headers.get("location");
    if (!to) throw new GithubError(`GitHub GET ${path}: redirect without an address`, 302);
    let res: Response;
    try {
      res = await fetch(to, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      throw new GithubError(`GitHub log is unreachable: ${e instanceof Error ? e.message : e}`);
    }
    if (!res.ok)
      throw new GithubError(`GitHub log download: ${res.status} ${res.statusText}`, res.status);
    return tailOf(res, max);
  }

  return {
    /** Runs of the workflows on a branch, newest first. */
    branchRuns: (branch: string): Promise<WorkflowRun[]> => runs(`branch=${enc(branch)}`),

    /** Runs of every workflow on one commit, newest first. */
    runsOfCommit: (sha: string): Promise<WorkflowRun[]> => runs(`head_sha=${enc(sha)}`, 3),

    /** The shas of a branch's commits, the head first, in ancestry order; at most 300. */
    async branchCommits(branch: string): Promise<string[]> {
      const out: string[] = [];
      for (let page = 1; page <= 3; page++) {
        const r = await g.request(
          "GET",
          `/repos/${repo}/commits?sha=${enc(branch)}&per_page=${PER_PAGE}&page=${page}`,
        );
        const list = Array.isArray(r.json) ? (r.json as { sha: string }[]) : [];
        out.push(...list.map((c) => c.sha));
        if (list.length < PER_PAGE) break;
      }
      return out;
    },

    /** Runs made for one tag, newest first. */
    tagRuns: (tag: string): Promise<WorkflowRun[]> => runs(`branch=${enc(tag)}&event=push`),

    /**
     * Runs of the repository's tags, newest first: the tags are listed and the
     * push runs whose ref is one of them are kept.
     */
    async runsOfTags(): Promise<WorkflowRun[]> {
      const names = await tagNames();
      if (names.size === 0) return [];
      return (await runs("event=push")).filter((r) => names.has(r.ref));
    },

    jobs,

    /** The jobs of a run that did not succeed. */
    async failedJobs(runId: number, attempt?: number): Promise<WorkflowJob[]> {
      return (await jobs(runId, attempt)).filter((j) => isBadConclusion(j.conclusion));
    },

    jobLog,

    /** The failed jobs of a run, each with the end of its log ; a log GitHub refuses to give is a GithubError. */
    async failedJobLogs(
      runId: number,
      max = LOG_EXCERPT_MAX,
      attempt?: number,
    ): Promise<FailedJob[]> {
      const failed = (await jobs(runId, attempt)).filter((j) => isBadConclusion(j.conclusion));
      const out: FailedJob[] = [];
      for (const j of failed) {
        const excerpt = await jobLog(j.id, max);
        out.push({ ...j, excerpt });
      }
      return out;
    },

    /** Rerun only the failed jobs of a run (the jobs that passed are kept). */
    async rerunFailedJobs(runId: number): Promise<void> {
      await g.request("POST", `/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`);
    },

    /** Where commit `a` stands against `b`: before it (an ancestor), after it, the same, or on another line. */
    async compareCommits(a: string, b: string): Promise<CommitOrder> {
      if (a === b) return "same";
      const r = await g.request("GET", `/repos/${repo}/compare/${enc(a)}...${enc(b)}`);
      const s = (r.json as { status?: string } | null)?.status;
      // `b` is ahead of `a`: `a` is an ancestor of `b`.
      if (s === "ahead") return "before";
      if (s === "behind") return "after";
      if (s === "identical") return "same";
      if (s === "diverged") return "diverged";
      throw new GithubError(`GitHub compare ${a}...${b}: unknown status ${String(s)}`);
    },
  };
}

export type GithubActions = ReturnType<typeof actionsGithub>;
