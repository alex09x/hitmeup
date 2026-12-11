/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The main check lane (no Rust counterpart), beside the CI watcher. It is no
// agent role and starts no Run. For each repository whose project has the
// setting `main_check` it finds the head of the base branch, and when the head
// is not the one checked last and the rule's least interval has passed since
// the last run, it runs the rule's argv (no shell) in a fresh checkout of that
// commit, with the rule's time limit and a bound on the output, and reports
// green or red to `ci/base` (source "stand"). A timeout or a failure to start
// is red with that reason. A head that changes during a run is checked next,
// after the interval. A repository whose profile is not trusted on this machine
// is said and not reported red. A report that could not be posted is kept and
// posted again at the next tick; it does not count toward the interval. One
// repository failing does not stop another.

import { type Client, files, segment } from "@hitmeup/client";
import { CI_EXCERPT_MAX, CI_LOG_MAX, type mainCheck } from "@hitmeup/proto";
import { z } from "zod";
import type { Git } from "./runner-git.ts";
import { CI_CHECK_MS } from "./worker-ci.ts";
import { withCheckout } from "./worker-deploy-checkout.ts";
import { runDeployStep, type StepResult } from "./worker-deploy-exec.ts";
import { persist, stateDir } from "./worker-state.ts";

const FILE = "main-check.json";

/** A repository whose project has the setting `main_check`, as the server lists it. */
export interface MainRepo {
  project: string;
  project_id: string;
  repo: string;
  /** The base branch. */
  branch: string;
  has_github: boolean;
  check: mainCheck.MainCheck;
}

/** What the lane needs from the machine (worker-main-check-env.ts makes the real ones). */
export interface MainDeps {
  git: Git;
  /** The clone that holds the head of the base branch, and the head; throws why it could not be read. */
  head(g: MainRepo): Promise<{ mirror: string; sha: string }>;
  /** Why the check may not run here (the profile is not trusted); undefined when it may. */
  untrusted(g: MainRepo): string | undefined;
  /** The folder the checkouts are made under (the system's temporary folder without it). */
  root?: string;
}

/** What the last finished run of a repository came to. */
const Done = z.object({
  /** The head the run was of. */
  sha: z.string(),
  /** When it ended. */
  at: z.number(),
  /** The first commit of the red period it is in, when red. */
  first_red: z.string().optional(),
  /** The last commit seen green. */
  last_green: z.string().optional(),
});
type Done = z.infer<typeof Done>;
const Entry = z.object({
  done: Done.optional(),
  /** A report whose post failed, with the state it makes: posted again at the next tick. */
  pending: z.object({ body: z.record(z.string(), z.unknown()), done: Done }).optional(),
});
const State = z.record(z.string(), Entry);
type State = z.infer<typeof State>;

function load(config: string): State {
  try {
    const r = State.safeParse(files.loadJson(stateDir(config), FILE));
    return r.success ? r.data : {};
  } catch {
    return {};
  }
}

const Listed = z.object({
  items: z.array(
    z.object({
      project: z.string(),
      project_id: z.string(),
      repo: z.string(),
      branch: z.string(),
      has_github: z.boolean(),
      check: z.unknown(),
    }),
  ),
});

/** The repositories whose project has a main check, in the projects this machine's account administers. */
export async function mainCheckRepos(
  c: Client,
  parse: (v: unknown) => mainCheck.MainCheck,
): Promise<MainRepo[]> {
  const r = Listed.safeParse(await c.call("GET", "/v1/worker/main-check-repos"));
  if (!r.success) throw new Error("Invalid main check repositories reply.");
  return r.data.items.map((i) => ({ ...i, check: parse(i.check) }));
}

/** Why a run was red, in one line. */
function reasonOf(r: StepResult, limitS: number): string {
  if (r.outcome === "timed_out")
    return `The main check timed out after ${limitS} s and was stopped.`;
  if (r.outcome === "not_started") return "The main check could not be started.";
  return r.exit === undefined
    ? "The main check ended without an exit status."
    : `The main check failed with exit status ${r.exit}.`;
}

/** The report of a finished run. */
function reportOf(g: MainRepo, sha: string, r: StepResult, prev: Done | undefined) {
  const base = { branch: g.branch, head_sha: sha, source: "stand", log: r.log };
  if (r.outcome === "ok") return { ...base, state: "green" };
  // The reason first, then the end of the log, within the limit.
  const why = `${reasonOf(r, g.check.timeout_s)}\n`;
  const text = why + r.log.slice(-(CI_EXCERPT_MAX - why.length));
  return {
    ...base,
    state: "red",
    first_red_sha: prev?.first_red ?? sha,
    ...(prev?.last_green !== undefined ? { last_green_sha: prev.last_green } : {}),
    run_url: `/v1/projects/${segment(g.project_id)}/repos/${segment(g.repo)}/ci/log`,
    excerpt: text,
  };
}

const post = (c: Client, g: MainRepo, body: Record<string, unknown>) =>
  c.call("POST", `/v1/worker/projects/${segment(g.project_id)}/repos/${segment(g.repo)}/ci/base`, {
    body,
  });

/** What was last said per repository: a standing reason is said once, not at each tick. */
const said = new Map<string, string>();

/**
 * Check the head of every listed repository that is due and report the result;
 * how many reports were sent. `say` tells what is not done and why.
 */
export async function watchMain(
  c: Client,
  config: string,
  listed: MainRepo[],
  deps: MainDeps,
  say: (line: string) => void,
  clock: () => number = Date.now,
  /** Told when the lane should look again: the nearest due time, at most `CI_CHECK_MS` away. */
  wake: (at: number) => void = () => {},
): Promise<number> {
  const state = load(config);
  let wakeAt = clock() + CI_CHECK_MS;
  const soonest = (at: number) => {
    if (at < wakeAt) wakeAt = at;
  };
  const next: State = {};
  let sent = 0;
  const seen = new Set<string>();
  for (const g of listed) {
    const key = `${g.project_id}/${g.repo}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const kept = state[key];
    if (kept !== undefined) next[key] = kept;
    const id = `${config}\0${key}`;
    const tell = (why: string) => {
      const line = `Main check of ${g.project}/${g.repo}: ${why}`;
      if (said.get(id) === line) return;
      said.set(id, line);
      say(line);
    };
    try {
      const untrusted = deps.untrusted(g);
      if (untrusted !== undefined) {
        // Said, not reported: the machine's owner has to trust the profile first.
        tell(`not run, ${untrusted}`);
        continue;
      }
      said.delete(id);
      // A report that failed to post goes first, and is not checked again.
      if (kept?.pending !== undefined) {
        await post(c, g, kept.pending.body);
        sent += 1;
        next[key] = { done: kept.pending.done };
        continue;
      }
      const last = kept?.done;
      const every = g.check.min_interval_minutes * 60_000;
      if (last !== undefined && clock() - last.at < every) {
        soonest(last.at + every);
        continue;
      }
      const head = await deps.head(g);
      if (last?.sha === head.sha) continue;
      const vars = { commit: head.sha, repo: g.repo, project: g.project };
      const result = await withCheckout(
        deps.git,
        head.mirror,
        head.sha,
        (cwd) =>
          runDeployStep(g.check.argv, vars, {
            cwd,
            timeoutMs: g.check.timeout_s * 1000,
            maxOutput: CI_LOG_MAX,
          }),
        deps.root,
      );
      const body = reportOf(g, head.sha, result, last);
      const at = clock();
      const done: Done =
        result.outcome === "ok"
          ? { sha: head.sha, at, last_green: head.sha }
          : {
              sha: head.sha,
              at,
              first_red: last?.first_red ?? head.sha,
              ...(last?.last_green !== undefined ? { last_green: last.last_green } : {}),
            };
      soonest(at + every);
      try {
        await post(c, g, body);
        sent += 1;
        next[key] = { done };
      } catch (e) {
        // The result is kept and posted at the next tick; it does not start the interval.
        next[key] = { ...(last !== undefined ? { done: last } : {}), pending: { body, done } };
        tell(
          `the report was not posted and is posted again at the next tick: ${(e as Error).message}`,
        );
      }
    } catch (e) {
      tell(`not run: ${(e as Error).message}`);
    }
  }
  wake(Math.max(wakeAt, clock()));
  if (JSON.stringify(next) !== JSON.stringify(state)) persist(config, FILE, JSON.stringify(next));
  return sent;
}
