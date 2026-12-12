/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group merge Run (no Rust counterpart): the base does not merge into the
// branch of a group, so the Run merges it there. The group branch and the base
// are fetched into the project's own store; the agent's folder is git's
// conflicted merge of the base into the group head (runner-build-merge.ts,
// runner-conflict.ts, as for a build whose result no longer merges); the agent
// resolves it; no conflict marker may be left; the result is a merge commit
// whose parents are [the group head the Run started from, the base commit] in
// that order, and the profile's checks run on it in clean copies (Job.checks).
// A resolution that keeps the group's version of every file is a valid result:
// the merge commit is still made, with its two parents (no "the agent changed
// nothing" check here). The commit is kept under the Run's ref in the store and
// never pushed: the Queue lands it on the group branch by fast-forward.

import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  GROUP_MERGE_REASON_MAX,
  type GroupMergeClaim,
  type GroupMergeJob,
  groupMergeRunRef,
} from "@hitmeup/proto";
import { billingOf } from "./agent-cost.ts";
import type { Chosen } from "./route.ts";
import { conflictFolder, plainConflict } from "./runner-build-merge.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { type Conflict, resolve } from "./runner-conflict.ts";
import type { Git, Tree } from "./runner-git.ts";
import { Job } from "./runner-job.ts";
import { runLimitMs } from "./runner-limit.ts";
import { indexPath } from "./runner-place.ts";
import { conflictPrompt } from "./runner-prompt.ts";
import { rulesSection } from "./runner-rules.ts";
import { notAllowed, withPrompt } from "./runner-start.ts";
import { useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

/** What a merge Run reports, without the claim and fence it answers. */
export type MergeOutcome =
  | {
      status: "ok";
      old_head: string;
      base_sha: string;
      head_sha: string;
      ref: string;
      checks: Obj[];
    }
  | { status: "failed"; reason: string };

/** The hand-off a merge Run is made of: the job's repository, profile and rules, under the Run `id`. */
export function mergeHandoff(
  job: GroupMergeJob,
  id: string,
  cfg: Pick<RunnerConfig, "profiles">,
): Obj {
  const local = cfg.profiles[job.profile.name];
  const paths = job.paths.length === 0 ? "not named" : job.paths.join(", ");
  return {
    run: { id, purpose: "group_merge" },
    repo: {
      name: job.repo,
      url: job.repo_url,
      base: job.repo_base ?? job.base,
      group_branch: job.branch,
    },
    profile: {
      name: job.profile.name,
      // The job names no revision: the one the owner trusted is checked against the commands.
      rev: local?.rev ?? -1,
      repo: job.repo,
      checks: job.profile.checks,
      timeout_s: job.profile.timeout_s,
    },
    rules: job.rules,
    run_limit_s: job.run_limit_s,
    // What the chooser reads as the work (route-catalog.ts workText).
    ticket: {
      title: `Merge ${job.base} into the group branch ${job.branch}`,
      text: `Resolve git's conflicted merge of the base into the group branch. Conflicting paths: ${paths}.`,
      criteria: [],
    },
  };
}

/** Why the Runner config `cfg` does not allow the merge job `job` here, if it does not. */
export const mergeDenied = (cfg: RunnerConfig, job: GroupMergeJob): string | undefined =>
  notAllowed(cfg, mergeHandoff(job, "check", cfg));

/** What the agent is asked: the conflict, where its sides are, and the project's rules. */
export function mergePrompt(addr: string, job: GroupMergeJob, h: Obj, [head, base]: string[]) {
  let p =
    `You are @${addr} on hitmeup, a builder. You resolve ONE merge in this folder, then you stop.\n\n` +
    `# Merge ${job.base} into the group branch ${job.branch}\n` +
    `The base branch ${job.base} (${base}) does not merge into the group branch ${job.branch} ` +
    `(${head}). The group branch holds the Tickets of group ${job.group} that landed on it; keep ` +
    "what they did and take what the base brought. Here the candidate is the head of the group " +
    "branch, and the base is the base commit merged into it. Leave no conflict marker in any file. " +
    "Do not commit, do not push, and do not change files that do not need it.\n";
  p += conflictPrompt(base ?? "", head ?? "");
  p += rulesSection(h);
  return p;
}

/** What a merge Run needs: its claim, this machine's policy and Git, and the agent that was chosen. */
export interface MergeRunInput {
  claim: GroupMergeClaim;
  cfg: RunnerConfig;
  /** Where the Run keeps its files (its folder and index files). */
  state: string;
  addr: string;
  /** A Git with an identity: the merge commit is made with it. */
  git: Git;
  chosen: Chosen;
  /** The machine's config folder, where the dollar ledger of an API-key agent is kept. */
  ledger?: string;
  /** The local cap of the agent's time (s), when the role files set one. */
  cap?: number;
  /** Ends the agent and the checks from outside (a stopping worker). */
  cancel: Promise<string>;
}

const REASON_MAX = GROUP_MERGE_REASON_MAX;
const clip = (s: string) => {
  const t = s.trim() === "" ? "the merge Run failed" : s.trim();
  return t.length <= REASON_MAX ? t : `${t.slice(0, REASON_MAX - 1)}…`;
};
const failed = (why: string): MergeOutcome => ({ status: "failed", reason: clip(why) });

/** The first check that did not pass; a check left for the full test is not one. */
function red(checks: Obj[]): Obj | undefined {
  return checks.find((v) => v.left !== true && (v.exit !== 0 || v.skipped === true));
}

/** Run the merge of the claim: a merge commit under the Run's ref, or why not. */
export async function groupMergeRun(i: MergeRunInput): Promise<MergeOutcome> {
  const job = i.claim.job;
  const id = i.claim.claim;
  const h = mergeHandoff(job, id, i.cfg);
  const denied = notAllowed(i.cfg, h);
  if (denied !== undefined) return failed(`The merge job is not taken here: ${denied}.`);
  const { git, state } = i;
  const run = new Job({
    cfg: { ...i.cfg, ...(i.chosen.acp ? { protocol: "acp" as const } : {}) },
    state,
    addr: i.addr,
    handoff: h,
    argv: i.chosen.argv,
    managed: i.chosen.after !== undefined,
    ...(i.chosen.want ? { want: i.chosen.want } : {}),
    ...(i.chosen.limit ? { limit: i.chosen.limit } : {}),
    ...(i.chosen.still ? { still: i.chosen.still } : {}),
    ...(i.chosen.after ? { after: i.chosen.after } : {}),
    ...(i.chosen.agent !== undefined ? { catalog: true } : {}),
    ...(i.ledger !== undefined ? { ledger: i.ledger } : {}),
    ...billingOf(i.chosen),
    cancel: i.cancel,
  });
  const idx = (name: string) => indexPath(state, id, name);
  let scope: string | undefined;
  try {
    const m = await useStore(git, i.cfg, state, job.repo);
    // Both into the store, never written to the remote.
    const oldHead = await git.base(m, job.repo_url, job.branch);
    const baseSha = await git.base(m, job.repo_url, job.base);
    const contained = await git.contains(m, baseSha, oldHead);
    if (contained && job.consolidation !== true)
      return failed(`The group branch ${job.branch} already has ${job.base} (${baseSha}).`);
    scope = await run.fresh("merge");
    const ws: Tree = { dir: join(scope, "tree"), index: idx("tree") };
    const merged = contained ? oldHead : await mergeOf(i, run, m, ws, scope, [oldHead, baseSha], h);
    if (typeof merged !== "string") return merged;
    const checks = await run.checks(git, m, oldHead, merged);
    const bad = red(checks);
    if (bad !== undefined) {
      const tail = typeof bad.tail === "string" ? bad.tail : "the command did not pass";
      return failed(`A profile check did not pass on the merge: ${tail}`);
    }
    const ref = groupMergeRunRef(job.group, id);
    await git.ok(m, ["update-ref", "--", ref, merged]);
    return { status: "ok", old_head: oldHead, base_sha: baseSha, head_sha: merged, ref, checks };
  } catch (e) {
    return failed((e as Error).message);
  } finally {
    for (const name of ["tree", "base", "candidate", "merge-probe", "check"])
      rmSync(idx(name), { force: true });
    // The Run's folder goes whole: the commit is in the store under the Run's ref.
    if (scope !== undefined) await run.drop(run.folder).catch(() => false);
  }
}

/**
 * The merge commit of `head` and `base`: git's own merge when they merge
 * cleanly, else the agent's resolution of the conflicted merge; a failed
 * outcome when the agent failed or left a marker.
 */
async function mergeOf(
  i: MergeRunInput,
  run: Job,
  m: string,
  ws: Tree,
  scope: string,
  [head, base]: [string, string],
  h: Obj,
): Promise<string | MergeOutcome> {
  const { git, state } = i;
  const id = i.claim.claim;
  const job = i.claim.job;
  const message = `Merge ${job.base} into ${job.branch}`;
  const probe = join(scope, "merge-output");
  const scratch = { dir: `${probe}.dir`, index: indexPath(state, id, "merge-probe") };
  let c: Conflict | undefined;
  try {
    c = await plainConflict(git, m, [head, base], scratch, probe);
  } catch (e) {
    return failed(`Git could not make the conflicted merge: ${(e as Error).message}`);
  }
  if (c === undefined) {
    // It merges cleanly now: git's merge, with the same two parents in the same order.
    const tree = await git.mergeTree(m, head, base, join(scope, "clean"));
    if (tree === undefined) return failed("Git names no conflict, yet the merge is not clean.");
    return git.ok(m, ["commit-tree", tree, "-p", head, "-p", base, "-m", message]);
  }
  await conflictFolder(git, m, ws, scope, c, [base, head], (name) => indexPath(state, id, name));
  const prompt = mergePrompt(i.addr, job, h, [head, base]);
  const [argv, stdin] = await withPrompt(run, prompt);
  const limit = runLimitMs({ timeout_s: i.cap ?? i.cfg.timeout_s }, h);
  const ran = await run.agent(argv, ws.dir, stdin, limit, []);
  if (!ran.ok()) return failed(`The agent failed: ${ran.why("the agent's program")}`);
  try {
    // No marker may be left; the tree may equal the group head's: it is still a merge.
    return await resolve(git, m, ws, c, [head, base], message, true);
  } catch (e) {
    return failed(`The resolution is not taken: ${(e as Error).message}`);
  }
}
