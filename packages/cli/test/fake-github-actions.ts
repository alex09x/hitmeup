/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The GitHub Actions part of the fake GitHub: scripted workflow runs with
// jobs and logs, tags, commit comparisons, and the rerun of failed jobs.

export interface FakeJob {
  id: number;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
  log: string;
}

export interface FakeWorkflowRun {
  id: number;
  name: string;
  /** The workflow's id; by default one id per name (set it to make two workflows share a name). */
  workflowId: number;
  sha: string;
  /** The branch or tag of the run (`head_branch`). */
  ref: string;
  event: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
  jobs: FakeJob[];
  /** The jobs an earlier attempt had, by attempt number (the attempts route); `jobs` are the latest attempt's. */
  attemptJobs?: Record<number, FakeJob[]>;
  /** The attempt of the run; a rerun makes it one higher. */
  attempt: number;
}

export interface FakeActions {
  runs: FakeWorkflowRun[];
  tags: string[];
  /** Run ids whose failed jobs were rerun. */
  reruns: number[];
  /** Runs right after the rerun of a run's failed jobs is accepted: a test puts the new outcome here. */
  onRerun?: (run: FakeWorkflowRun) => void;
  /** Job ids whose log request is answered with this status instead of the log. */
  logFailures: Map<number, number>;
  addRun(r: Partial<FakeWorkflowRun> & { sha: string; ref: string }): FakeWorkflowRun;
  /** The commits of a branch, head first, as the commits endpoint lists them (default: its runs' commits, last added first). */
  branchCommits: Map<string, string[]>;
  /** What the compare endpoint says of `base...head`. */
  setCompare(base: string, head: string, status: string): void;
}

export function newActions(): FakeActions & {
  compares: Map<string, string>;
  /** Log downloads, by job id, served on the redirect address. */
  logs: Map<number, string>;
} {
  const runs: FakeWorkflowRun[] = [];
  const compares = new Map<string, string>();
  const byName = new Map<string, number>();
  return {
    runs,
    tags: [],
    reruns: [],
    logFailures: new Map(),
    compares,
    branchCommits: new Map(),
    logs: new Map(),
    addRun: (r) => {
      const name = r.name ?? "ci";
      let wf = byName.get(name);
      if (wf === undefined) {
        wf = 500 + byName.size;
        byName.set(name, wf);
      }
      const run: FakeWorkflowRun = {
        id: 1000 + runs.length,
        name,
        workflowId: wf,
        event: "push",
        status: "completed",
        conclusion: "success",
        jobs: [],
        attempt: 1,
        ...r,
      };
      runs.push(run);
      return run;
    },
    setCompare: (base, head, status) => void compares.set(`${base}...${head}`, status),
  };
}

type State = ReturnType<typeof newActions>;

/** Answer an Actions, tags or compare request, or undefined when the path is not one of them. */
export function answerActions(
  a: State,
  repo: string,
  origin: string,
  method: string,
  path: string,
  url: URL,
  json: (v: unknown, status?: number) => Response,
): Response | undefined {
  const per = Number(url.searchParams.get("per_page") ?? 30);
  const pageNo = Number(url.searchParams.get("page") ?? 1);
  const slice = <T>(l: T[]): T[] => l.slice((pageNo - 1) * per, pageNo * per);
  const runJson = (r: FakeWorkflowRun) => ({
    id: r.id,
    name: r.name,
    workflow_id: r.workflowId,
    head_sha: r.sha,
    head_branch: r.ref,
    event: r.event,
    status: r.status,
    conclusion: r.conclusion,
    html_url: `https://github.com/${repo}/actions/runs/${r.id}`,
    created_at: "2026-01-01T00:00:00Z",
    run_attempt: r.attempt,
  });

  if (method === "GET" && path === "/actions/runs") {
    const branch = url.searchParams.get("branch");
    const event = url.searchParams.get("event");
    const sha = url.searchParams.get("head_sha");
    const list = a.runs
      .filter(
        (r) =>
          (!branch || r.ref === branch) && (!event || r.event === event) && (!sha || r.sha === sha),
      )
      .reverse();
    return json({ total_count: list.length, workflow_runs: slice(list).map(runJson) });
  }
  if (method === "GET" && path === "/tags") return json(slice(a.tags.map((name) => ({ name }))));
  const jobs = path.match(/^\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?\/jobs$/);
  if (method === "GET" && jobs) {
    const run = a.runs.find((r) => r.id === Number(jobs[1]));
    if (!run) return json({ message: "Not Found" }, 404);
    const all = (jobs[2] !== undefined && run.attemptJobs?.[Number(jobs[2])]) || run.jobs;
    const list = slice(all).map((j) => ({
      id: j.id,
      name: j.name,
      status: j.status,
      conclusion: j.conclusion,
      html_url: `https://github.com/${repo}/actions/runs/${run.id}/job/${j.id}`,
    }));
    return json({ total_count: all.length, jobs: list });
  }
  const rerun = path.match(/^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/);
  if (method === "POST" && rerun) {
    const run = a.runs.find((r) => r.id === Number(rerun[1]));
    if (!run) return json({ message: "Not Found" }, 404);
    a.reruns.push(run.id);
    run.attempt += 1;
    a.onRerun?.(run);
    return json({}, 201);
  }
  const log = path.match(/^\/actions\/jobs\/(\d+)\/logs$/);
  if (method === "GET" && log) {
    const job = a.runs
      .flatMap((r) => [...r.jobs, ...Object.values(r.attemptJobs ?? {}).flat()])
      .find((j) => j.id === Number(log[1]));
    if (!job) return json({ message: "Not Found" }, 404);
    const bad = a.logFailures.get(job.id);
    if (bad)
      return json(
        { message: bad === 403 ? "Resource not accessible by integration" : "Server Error" },
        bad,
      );
    a.logs.set(job.id, job.log);
    return new Response(null, {
      status: 302,
      headers: { location: `${origin}/_logs/${job.id}` },
    });
  }
  if (method === "GET" && path === "/commits") {
    const branch = url.searchParams.get("sha") ?? "";
    const shas =
      a.branchCommits.get(branch) ??
      [...new Set(a.runs.filter((r) => r.ref === branch).map((r) => r.sha))].reverse();
    return json(slice(shas).map((sha) => ({ sha })));
  }
  const cmp = path.match(/^\/compare\/(.+)$/);
  if (method === "GET" && cmp) {
    const status = a.compares.get(cmp[1] ?? "");
    return status ? json({ status }) : json({ message: "Not Found" }, 404);
  }
  return undefined;
}
