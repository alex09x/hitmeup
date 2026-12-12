/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build whose result does not merge with the base as it is now, at the end
// of the Run: the conflicted merge of the current base and the result becomes
// the agent's folder (runner-conflict.ts, as for a fix Run), the agent runs
// again in the same Run, and its resolution is taken as a merge commit with
// both parents, only with no conflict marker left. The Run report says that
// the base moved, which paths conflicted, and how it ended.

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { commentEnv } from "./runner-comments.ts";
import {
  type Conflict,
  evidence,
  mergeTreeOutput,
  preservePrompt,
  resolve,
  writePaths,
} from "./runner-conflict.ts";
import type { Git, Tree } from "./runner-git.ts";
import type { Job } from "./runner-job.ts";
import { runLimitMs } from "./runner-limit.ts";
import { indexPath } from "./runner-place.ts";
import { checkHandedOver, Preserved } from "./runner-preserve.ts";
import { conflictPrompt, handoffPrompt } from "./runner-prompt.ts";
import { withPrompt } from "./runner-start.ts";

/** The old failure of a result that does not merge, which a failed resolution keeps. */
export const NO_MERGE = "its result does not merge with the base branch as it is now";

/** What the in-Run resolution needs from the Run that is ending. */
export interface MergeInput {
  job: Job;
  git: Git;
  /** The project's own repository (the store). */
  mirror: string;
  /** The agent's checkout. */
  ws: Tree;
  /** The folder of the agent: `tree`, `base`, `candidate` and the files beside them. */
  agentDir: string;
  /** The base as it is now, and the result taken from the agent's folder. */
  now: string;
  taken: string;
  message: string;
  /** The file the agent writes its words to. */
  said: string;
  /** The Run's report: the sentence is added to its words. */
  report: { words?: string };
}

/**
 * Room for the path list in the sentence: all of the report limit (8000) but a margin for
 * the rest of the sentence. Only a list longer than the report itself can hold is cut.
 */
const PATHS_ROOM = 7600;

/**
 * The sentence the Run report gets. The outcome comes before the paths, so no
 * number or length of paths clips the outcome.
 */
export function sentence(c: Conflict | undefined, outcome: string): string {
  const head = `The base moved on while this Run built: the conflict was ${outcome}; conflicted paths: `;
  if (c?.paths === undefined) return `${head}not named by git.`;
  // Every path is named. A long list is written compactly and without loss: the paths of a
  // folder share it (`dir/{a,b}`); only a list that even so exceeds what the server keeps
  // of a report (8000 characters) is cut, at the end, after the outcome.
  const full = c.paths.join(", ");
  const list = full.length <= PATHS_ROOM ? full : grouped(c.paths);
  return `${head}${list}.`;
}

/** The paths with the shared folder written once: `dir/{a,b}, other.ts`. */
function grouped(paths: string[]): string {
  const dirs = new Map<string, string[]>();
  for (const p of paths) {
    const i = p.lastIndexOf("/");
    const dir = i < 0 ? "" : p.slice(0, i + 1);
    dirs.set(dir, [...(dirs.get(dir) ?? []), p.slice(i + 1)]);
  }
  const parts: string[] = [];
  for (const [dir, names] of dirs) {
    if (dir === "" || names.length === 1) parts.push(...names.map((n) => dir + n));
    else parts.push(`${dir}{${names.join(",")}}`);
  }
  return parts.join(", ");
}

/**
 * git's conflicted merge of `now` and `taken`, made with a plain `git merge --no-commit --no-ff`
 * in a scratch checkout of `now` (so it needs no `merge-tree --write-tree`, any git will do).
 * The files with their markers are taken as a tree in the store; undefined when they merge cleanly.
 */
export async function plainConflict(
  git: Git,
  m: string,
  [now, taken]: [string, string],
  scratch: Tree,
  listing: string,
): Promise<Conflict | undefined> {
  rmSync(scratch.dir, { recursive: true, force: true });
  try {
    await git.export(m, scratch, now);
    const merged = await git.run(scratch.dir, undefined, [
      "merge",
      "--no-commit",
      "--no-ff",
      "--quiet",
      taken,
    ]);
    if (merged.ok()) return undefined;
    if (merged.exit !== 1 || merged.stopped !== undefined) throw new Error(merged.why("git merge"));
    // The unmerged paths, as bytes, before the files with their markers are added.
    const names = `${listing}.names`;
    const fd = openSync(names, "w");
    let diff: Awaited<ReturnType<Git["run"]>>;
    try {
      diff = await git.run(
        scratch.dir,
        undefined,
        ["diff", "--name-only", "--diff-filter=U", "-z"],
        fd,
      );
    } finally {
      closeSync(fd);
    }
    if (!diff.ok()) throw new Error(diff.why("git diff"));
    const own = { dir: scratch.dir, index: join(scratch.dir, ".git", "index") };
    await git.at(m, own, ["add", "--all"]);
    const tree = await git.at(m, own, ["write-tree"]);
    const raw = Buffer.concat([Buffer.from(`${tree}\0`), readFileSync(names)]);
    rmSync(names, { force: true });
    writeFileSync(listing, raw);
    const [sha, paths] = mergeTreeOutput(raw);
    return { tree: sha, paths, listing };
  } finally {
    rmSync(scratch.dir, { recursive: true, force: true });
    rmSync(scratch.index, { force: true });
  }
}

/**
 * The agent's folder for conflict `c`: git's conflicted merge as `ws`, with
 * `base` and `candidate` checked out beside it and the conflicted paths in
 * `conflicted-paths.txt` (the layout the conflict prompt describes).
 */
export async function conflictFolder(
  git: Git,
  m: string,
  ws: Tree,
  agentDir: string,
  c: Conflict,
  [base, candidate]: [string, string],
  indexOf: (name: string) => string,
): Promise<void> {
  await git.export(m, ws, c.tree);
  for (const [name, sha] of [
    ["base", base],
    ["candidate", candidate],
  ] as const) {
    const dir = join(agentDir, name);
    rmSync(dir, { recursive: true, force: true });
    const idx = indexOf(name);
    await git.export(m, { dir, index: idx }, sha);
    rmSync(idx, { force: true });
  }
  await git.scratch(ws.dir);
  writePaths(c, join(agentDir, "conflicted-paths.txt"));
}

/** The sentence goes first, so the report's length limit clips the agent's words, not it. */
function say(report: { words?: string }, text: string): void {
  report.words =
    report.words === undefined || report.words === "" ? text : `${text}\n\n${report.words}`;
}

/**
 * The result merged with the base: the commit of the agent's resolution (it has
 * the base as a parent). Throws the old failure, with the reason, when it is not resolved.
 */
export async function resolveInRun(a: MergeInput): Promise<string> {
  const { job, git, mirror: m, ws, agentDir, now, taken, report } = a;
  const state = job.j.state;
  const id = job.id;
  let c: Conflict | undefined;
  const fail = (why: string): never => {
    say(report, sentence(c, "not resolved"));
    throw new Error(`${NO_MERGE}: ${why}`);
  };
  const probe = `${indexPath(state, id, "merge-probe")}.merge-output`;
  mkdirSync(dirname(probe), { recursive: true });
  try {
    const scratch = { dir: `${probe}.dir`, index: indexPath(state, id, "merge-probe") };
    c = await plainConflict(git, m, [now, taken], scratch, probe);
  } catch (e) {
    return fail((e as Error).message);
  }
  if (c === undefined) return fail("git does not name a conflict to resolve");
  // The folder of the agent becomes git's conflicted merge, the base and the result beside it.
  rmSync(ws.dir, { recursive: true, force: true });
  rmSync(ws.index, { force: true });
  // What the first start left beside the folder (its temporary folder, its handover record
  // and its output): each start of the agent makes these anew.
  for (const name of ["tmp", "agent", "agent-output.jsonl"])
    rmSync(join(agentDir, name), { recursive: true, force: true });
  await conflictFolder(git, m, ws, agentDir, c, [now, taken], (name) => indexPath(state, id, name));
  const seen = evidence(a.job.handoff, c, now);
  const more = conflictPrompt(now, taken) + (await preservePrompt(git, m, seen));
  const prompt = handoffPrompt(job.j.addr, job.handoff, a.said, more);
  if (job.preserving) throw new Preserved();
  const [argv, stdin] = await withPrompt(job, prompt);
  const ran = await job.agent(
    argv,
    ws.dir,
    stdin,
    runLimitMs(job.cfg, job.handoff),
    commentEnv(job.handoff, a.said),
  );
  checkHandedOver(job, ran, undefined);
  if (!ran.ok()) return fail(ran.why("the agent's program"));
  // Markers left, or a resolution that does not merge: the old failure, with the reason.
  let merged: string | undefined;
  try {
    const resolved = await resolve(git, m, ws, c, [now, taken], a.message);
    merged = await git.merged(m, [now, resolved], indexPath(state, id, "merge"));
  } catch (e) {
    return fail((e as Error).message);
  }
  if (merged === undefined) return fail("the resolution does not merge with the base");
  await git.keep(m, id, merged);
  say(report, sentence(c, "resolved in this Run"));
  return merged;
}
