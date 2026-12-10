/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue's landing of a group's Ticket (no Rust counterpart): the Ticket
// lands on the branch of its group, `hmu/group/g<N>`, not on the repository
// base. The branch is made on the remote from the base when the group starts
// (queue-branches.ts); a landing never makes it again, and stops if it is gone
// (`requireBranch`). The landing is the same as on the base, with the
// same lease and the same read-back, and the base itself is never moved.

import { groups } from "@hitmeup/proto";
import { type Failure, fail } from "./failure.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import type { Git } from "./runner-git.ts";
import { landingRemote } from "./runner-git-folder.ts";

const config = (why: string) => fail("client.config", why);
const noWord = (why: string) => fail("client.transport", line(why, 800));

/** The branch of the group hand-off `q` names; undefined when `q` lands on the base. */
export function groupBranch(q: unknown): string | undefined {
  const g = at(q, "group_branch");
  if (g === undefined || g === null) return undefined;
  if (typeof g !== "string" || !groups.GROUP_BRANCH.test(g))
    throw config("The Queue hand-off names a group branch of an unknown form.");
  return g;
}

const gitFailed = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (e) {
    if ((e as Failure).errorCode !== undefined) throw e;
    throw noWord((e as Error).message);
  }
};

/**
 * The landing of a group's Ticket needs its branch on the remote: the branch
 * is made when the group starts, and a Ticket may already be on it. If it is
 * gone now, making it again from the base would drop what landed before, so
 * the landing stops and a person restores it.
 */
export async function requireBranch(
  git: Git,
  mirror: string,
  url: string,
  branch: string,
): Promise<void> {
  const remote = await gitFailed(landingRemote(git, mirror, url));
  if ((await gitFailed(git.remote(mirror, remote, `refs/heads/${branch}`))) !== undefined) return;
  throw config(
    `The group branch ${branch} is gone from the remote. It is not made again, because Tickets that landed on it would be lost. A person restores it to the last landed commit.`,
  );
}

/**
 * Make `branch` at `url` from `base` when the remote has no such branch;
 * a branch that is there stays as it is (it only ever moves by a landing).
 * The push names the absent ref as its lease, so two Queues cannot both make it.
 * Only the start of a group makes a branch; a landing never does (requireBranch).
 */
export async function ensureBranch(
  git: Git,
  mirror: string,
  url: string,
  base: string,
  branch: string,
): Promise<void> {
  const remote = await gitFailed(landingRemote(git, mirror, url));
  const ref = `refs/heads/${branch}`;
  if ((await gitFailed(git.remote(mirror, remote, ref))) !== undefined) return;
  const from = await gitFailed(git.base(mirror, url, base));
  const e = await git.push(mirror, remote, from, ref);
  if (e !== undefined && (await gitFailed(git.remote(mirror, remote, ref))) === undefined)
    throw noWord(e.why);
}
