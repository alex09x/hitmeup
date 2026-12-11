/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A candidate whose checks fail only on formatting: the owner's policy may
// name, per profile, a format-fix argv (`format_fix` in the Runner policy). When the check list
// fails, that argv runs in a clean copy of the candidate; if it changed files,
// the result becomes the candidate (still one commit on its base, with the
// same message and author) and the whole check list runs again. Only a green
// rerun counts. No change, a failing fix or a failing rerun leaves the first
// attempt as it was: an ordinary failed Run, with the old head.

import { join } from "node:path";
import { at } from "./json.ts";
import type { Git } from "./runner-git.ts";
import { singleCandidate, verifyAuthors } from "./runner-git-author.ts";
import type { Job } from "./runner-job.ts";
import { indexPath } from "./runner-place.ts";

type Fact = Record<string, unknown>;

/** What the format fix did, kept with the Run's facts next to the checks of the second attempt. */
export interface FormatFixFact {
  argv: string[];
  /** The candidate's head before the fix and after it. */
  from_head: string;
  head: string;
  /** The number of the fix's entry in the Run's activity list. */
  entry: number;
  /** The check list of the first attempt, which failed. */
  first: Fact[];
}

export interface Checked {
  checks: Fact[];
  head: string;
  fix?: FormatFixFact;
}

/** Whether the list has a check that ran and did not pass (a skipped or left one did not run). */
export const hasFailed = (checks: Fact[]): boolean =>
  checks.some((c) => c.skipped !== true && c.exit !== 0);

/**
 * The profile's checks on `head`; after a failure, the profile's format fix and a second
 * attempt on the fixed candidate. Returns the checks that count and the head they ran on.
 */
export async function checkedWithFix(
  job: Job,
  git: Git,
  m: string,
  base: string,
  head: string,
): Promise<Checked> {
  const first = await job.checks(git, m, base, head);
  const argv = job.cfg.format_fix[String(at(at(job.handoff, "profile"), "name"))];
  if (argv === undefined || !hasFailed(first)) return { checks: first, head };
  try {
    const fixed = await fixAndRecheck(job, git, m, base, head, argv);
    if (fixed === undefined) return { checks: first, head };
    const [again, newHead, entry] = fixed;
    if (hasFailed(again)) return { checks: first, head };
    await git.keep(m, job.id, newHead);
    return {
      checks: again,
      head: newHead,
      fix: { argv, from_head: head, head: newHead, entry, first },
    };
  } catch {
    // A fix that could not be made is not a reason of its own: the first failure stands.
    return { checks: first, head };
  }
}

/** The fix on a clean copy of `head`, then the checks on what it made; undefined when it changed nothing. */
async function fixAndRecheck(
  job: Job,
  git: Git,
  m: string,
  base: string,
  head: string,
  argv: string[],
): Promise<[Fact[], string, number] | undefined> {
  const t = at(at(job.handoff, "profile"), "timeout_s");
  const timeoutMs = (typeof t === "number" ? t : 900) * 1000;
  const scope = await job.fresh("fmt-fix");
  const tree = { dir: join(scope, "tree"), index: indexPath(job.j.state, job.id, "fmt") };
  let entry: number;
  let candidate: string | undefined;
  try {
    await git.export(m, tree, head);
    const [n, done] = await job.watched(argv, tree.dir, timeoutMs, []);
    entry = n;
    if (!done.ok()) return undefined;
    const message = (await git.ok(m, ["show", "-s", "--format=%B", head, "--"])).trim();
    candidate = await git.snapshot(m, tree, head, message);
    if (candidate === undefined) return undefined;
    // Still one commit on its base, as a kept candidate must be.
    candidate = await singleCandidate(git, m, base, candidate, message);
  } finally {
    await job.drop(scope);
  }
  await verifyAuthors(git, m, base, candidate);
  return [await job.checks(git, m, base, candidate), candidate, entry];
}
