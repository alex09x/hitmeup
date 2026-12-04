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

import { delegation, work as workProto } from "@hitmeup/proto";
import { at } from "./json.ts";
import type { RunnerConfig } from "./runner-config.ts";
import type { Git } from "./runner-git.ts";
import type { Job } from "./runner-job.ts";
import { approved } from "./runner-shape.ts";

export const str = (v: unknown, ...path: string[]) => {
  const x = path.reduce<unknown>((o, k) => at(o, k), v);
  return typeof x === "string" ? x : "";
};
export const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
export const failed = (why: string) => ({ failed: why });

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

/** Where a Run starts: the result of the Run before when there is one, else `base`. */
export async function startCommit(git: Git, m: string, h: unknown, base: string): Promise<string> {
  const earlier = isObj(at(h, "previous"))
    ? at(h, "previous")
    : at(at(h, "delegation"), "previous");
  const prev = str(earlier, "head_sha") || str(earlier, "head");
  if (prev === "") return base;
  try {
    await git.fetchCommit(m, str(h, "repo", "url"), str(earlier, "ref"), prev);
  } catch (e) {
    throw new Error(`the result of the Run before could not be fetched: ${(e as Error).message}`);
  }
  if (at(at(h, "delegation"), "direction") === "in" && !(await git.contains(m, base, prev))) {
    throw new Error("The previous delegated result does not include the agreed base.");
  }
  return prev;
}

/** The prompt as the last argument, or on standard input. */
export function withPrompt(job: Job, prompt: string): [string[], string | undefined] {
  return job.cfg.prompt === "arg"
    ? [[...job.j.argv, prompt], undefined]
    : [[...job.j.argv], prompt];
}
