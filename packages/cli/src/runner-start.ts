/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a Run checks and reads before it starts: the owner's allow list, the
// hand-off's fields, the commit it starts from.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { delegation, groups, leadNow, work as workProto } from "@hitmeup/proto";
import { at } from "./json.ts";
import type { RunnerConfig } from "./runner-config.ts";
import type { Git } from "./runner-git.ts";
import type { Job } from "./runner-job.ts";
import { leadDenied } from "./runner-lead.ts";
import { approved } from "./runner-shape.ts";

export const str = (v: unknown, ...path: string[]) => {
  const x = path.reduce<unknown>((o, k) => at(o, k), v);
  return typeof x === "string" ? x : "";
};
export const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
export const failed = (why: string) => ({ failed: why });

/**
 * The branch a Run starts from and is measured against: the group's branch when the
 * hand-off carries one, else the repository base. notAllowed still compares the base.
 */
export function startBranch(h: unknown): string {
  const g = at(at(h, "repo"), "group_branch");
  if (g === undefined || g === null) return str(h, "repo", "base");
  if (typeof g !== "string" || !groups.GROUP_BRANCH.test(g))
    throw new Error("the hand-off names a group branch that is not one");
  return g;
}

/** Why the hand-off `h` is not what policy `cfg` allows, if it is not. */
export function notAllowed(cfg: RunnerConfig, h: unknown): string | undefined {
  if (isObj(at(h, "delegation")) || at(at(h, "run"), "purpose") === "verify")
    return delegation.CONSENT_REQUIRED;
  const [repo, p] = [at(h, "repo"), at(h, "profile")];
  const allowed = cfg.repos[str(repo, "name")];
  if (
    allowed === undefined ||
    allowed.url !== str(repo, "url") ||
    allowed.base !== str(repo, "base")
  ) {
    return "its repository is not the one this machine's owner allowed";
  }
  const raw = at(p, "checks");
  const checks =
    Array.isArray(raw) &&
    raw.every((c) => Array.isArray(c) && c.every((x) => typeof x === "string"))
      ? (raw as string[][])
      : [];
  const num = (k: string) => (Number.isInteger(at(p, k)) ? (at(p, k) as number) : -1);
  const [rev, timeout] = [num("rev"), num("timeout_s")];
  const digest = workProto.profileDigest(str(p, "name"), rev, str(p, "repo"), checks, timeout);
  const local = cfg.profiles[str(p, "name")];
  const same = local !== undefined && local.rev === rev && local.sha256 === digest;
  const sound = str(p, "repo") === str(repo, "name") && checks.every((c) => c.length > 0);
  return same && sound
    ? undefined
    : "its check commands are not the ones this machine's owner allowed";
}

/** Why a hand-off is not taken here, before anything runs. */
export function handoffDenied(cfg: RunnerConfig, h: unknown): string | undefined {
  if (
    isObj(at(h, "delegation")) ||
    at(at(h, "run"), "purpose") === "verify" ||
    (at(at(h, "request"), "origin") ?? null) !== null
  ) {
    return delegation.CONSENT_REQUIRED;
  }
  // A plan review reads no repository: it has only the Request and its draft.
  if (at(at(h, "run"), "purpose") === "plan_review") return undefined;
  // So does the lead round of a plan.
  if (at(at(h, "run"), "purpose") === "plan_lead") return undefined;
  // A lead Run reads the repository at its base commit: only the binding is checked.
  if (at(at(h, "run"), "purpose") === "lead") return leadDenied(cfg, h);
  if (at(at(h, "run"), "purpose") === "shape") {
    try {
      approved(cfg, h);
      return undefined;
    } catch (e) {
      return (e as Error).message;
    }
  }
  return notAllowed(cfg, h);
}

/** For a delegated part coming in: the agreed base, while the mapped branch has it. */
export async function pinnedBase(
  git: Git,
  m: string,
  h: unknown,
  current: string,
): Promise<string> {
  if (at(at(h, "delegation"), "direction") !== "in") return current;
  const pinned = str(h, "delegation", "expected_base");
  if (!delegation.sha(pinned) || !(await git.contains(m, pinned, current))) {
    throw new Error("The expected delegation base is not available in the mapped branch.");
  }
  return pinned;
}

/**
 * The failure text of a result that cannot be fetched (the earlier result of a fix, or the
 * candidate of a review: `whose`): the ref is absent from the repository, or something else
 * failed (its own git message). One such failure puts the Ticket to waiting for the lead,
 * since another Run would fail the same way.
 */
export async function unfetchable(
  git: Git,
  m: string,
  ref: string,
  sha: string,
  message: string,
  whose = "of the Run before",
): Promise<string> {
  const short = sha.slice(0, 8);
  let absent = false;
  try {
    absent = (await git.remote(m, m, ref)) === undefined;
  } catch {
    absent = false;
  }
  const todo = "Restore the result and resume the Ticket, or end the Ticket.";
  return leadNow(
    absent
      ? `the result ref ${ref} (commit ${short}) ${whose} is not in the repository. ${todo}`
      : `the result ref ${ref} (commit ${short}) ${whose} could not be fetched: ${message}. ${todo}`,
  );
}

/** Where a Run starts: the result of the Run before when there is one, else `base`. */
export async function startCommit(git: Git, m: string, h: unknown, base: string): Promise<string> {
  const earlier = isObj(at(h, "previous"))
    ? at(h, "previous")
    : at(at(h, "delegation"), "previous");
  const prev = str(earlier, "head_sha") || str(earlier, "head");
  if (prev === "") return base;
  // A Ticket returned from Done: its earlier result already lies in the group branch (or
  // the base), so the Run starts from `base` and never fetches the old result.
  if (at(earlier, "landed") === true) return base;
  try {
    // The result of the Run before is a ref of the store (candidates are never pushed anywhere).
    await git.fetchCommit(m, m, str(earlier, "ref"), prev);
  } catch (e) {
    throw new Error(await unfetchable(git, m, str(earlier, "ref"), prev, (e as Error).message));
  }
  if (at(at(h, "delegation"), "direction") === "in" && !(await git.contains(m, base, prev))) {
    throw new Error("The previous delegated result does not include the agreed base.");
  }
  return prev;
}

/**
 * The most bytes of a prompt given whole as one argument. Linux takes at most
 * 128 KiB in one argument (32 pages of 4 KiB), and the command line and the
 * environment share one limit, so a longer prompt goes in a file.
 */
export const ARG_PROMPT_MAX = 96 * 1024;

/** The name of the file a prompt too long for one argument is written to. */
export const PROMPT_FILE = "prompt.md";

/** The argument that stands for a prompt written to `file`. */
export const longPrompt = (file: string) =>
  `Your instructions are too long for one argument. They are in the file ${file}. Read that whole file first and do what it says: it is your prompt, word for word.`;

/**
 * The prompt as the last argument, or on standard input. A prompt too long
 * for one argument (the knowledge-base entries of the project's rules can make it so) is
 * written whole to a file of the Run, and the argument names that file.
 */
export async function withPrompt(
  job: Job,
  prompt: string,
): Promise<[string[], string | undefined]> {
  if (job.cfg.prompt !== "arg") return [[...job.j.argv], prompt];
  if (Buffer.byteLength(prompt) <= ARG_PROMPT_MAX) return [[...job.j.argv, prompt], undefined];
  const file = join(await job.fresh("prompt"), PROMPT_FILE);
  writeFileSync(file, prompt);
  return [[...job.j.argv, longPrompt(file)], undefined];
}
