/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI watcher's read of the release workflow on tags (no Rust counterpart).
// For each tag a group's release made (the server lists them), the workflow
// runs of that tag give a verdict: every workflow finished, at least one
// succeeded and each other one succeeded, was skipped or is neutral (a
// workflow that does not apply to tags) is a success (the release link is the
// repository's release page of the tag); a finished workflow with any other
// conclusion is a failure with its job names as the reason and its run link;
// a workflow still running, or only skipped ones, says nothing yet.

import { type Client, segment } from "@hitmeup/client";
import type { GithubActions, WorkflowRun } from "./github-actions.ts";

/** Conclusions that do not fail a release: success, and workflows that do not apply to tags. */
const TAG_OK = new Set(["success", "skipped", "neutral"]);

/** The verdict on one tag. */
export type TagVerdict =
  | { ok: true; run: WorkflowRun }
  | { ok: false; run: WorkflowRun }
  | undefined;

/**
 * The newest run of each workflow among the runs of one tag (ids as the order).
 * Intended: a rerun that succeeds after a failure publishes the release.
 */
function latestPerWorkflow(runs: WorkflowRun[]): WorkflowRun[] {
  const by = new Map<string, WorkflowRun>();
  for (const r of runs) {
    const key = r.workflowId !== 0 ? `id:${r.workflowId}` : `name:${r.name}`;
    const have = by.get(key);
    if (have === undefined || r.id > have.id) by.set(key, r);
  }
  return [...by.values()];
}

/** The verdict of the runs of one tag: undefined with no run or while one still runs. */
export function tagVerdict(runs: WorkflowRun[]): TagVerdict {
  const latest = latestPerWorkflow(runs);
  if (latest.length === 0) return undefined;
  const bad = latest.find((r) => r.status === "completed" && !TAG_OK.has(r.conclusion ?? ""));
  if (bad !== undefined) return { ok: false, run: bad };
  if (latest.some((r) => r.status !== "completed")) return undefined;
  const wins = latest.filter((r) => r.conclusion === "success");
  if (wins.length === 0) return undefined;
  return { ok: true, run: wins.reduce((a, b) => (b.id > a.id ? b : a)) };
}

/** The reason of a failed run: its name, its conclusion and the jobs that did not succeed. */
async function whyOf(a: GithubActions, run: WorkflowRun): Promise<string> {
  const jobs = await a.failedJobs(run.id);
  const names = jobs.map((j) => `${j.name} (${j.conclusion ?? j.status})`).join(", ");
  const base = `Workflow "${run.name}" ${run.conclusion ?? "failed"}`;
  return (names === "" ? `${base}.` : `${base}; failed jobs: ${names}.`).slice(0, 2_000);
}

/**
 * Read the workflow runs of the awaited `tags` of the project's repository
 * `repo` (GitHub `slug`; only the tags the server lists for it) and report
 * the verdicts to the server; how many reports were sent.
 */
export async function watchTags(
  c: Client,
  projectId: string,
  repo: string,
  slug: string,
  a: GithubActions,
  tags: string[],
): Promise<number> {
  if (tags.length === 0) return 0;
  const wanted = new Set(tags);
  const byTag = new Map<string, WorkflowRun[]>();
  for (const r of await a.runsOfTags()) {
    if (!wanted.has(r.ref)) continue;
    byTag.set(r.ref, [...(byTag.get(r.ref) ?? []), r]);
  }
  let sent = 0;
  for (const [tag, runs] of byTag) {
    const v = tagVerdict(runs);
    if (v === undefined) continue;
    const body = v.ok
      ? {
          repo,
          tag,
          ok: true,
          run_url: v.run.url,
          release_url: `https://github.com/${slug}/releases/tag/${encodeURIComponent(tag)}`,
        }
      : { repo, tag, ok: false, run_url: v.run.url, why: await whyOf(a, v.run) };
    await c.call("POST", `/v1/worker/projects/${segment(projectId)}/release-tag`, { body });
    sent += 1;
  }
  return sent;
}
