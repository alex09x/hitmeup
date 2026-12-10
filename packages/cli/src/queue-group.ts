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

/** Whose a group branch is: the project and the group the Queue made it for. */
export interface BranchOwner {
  project: string;
  group: string;
}

const part = (s: string) => s.replace(/[^0-9A-Za-z_-]/g, "_");

/**
 * The record of a branch's owner, kept on the remote beside the branch: a ref named after the
 * branch, the project and the group, at the commit the branch was made from. Group codes are
 * only project-local, so the name of a branch alone does not say whose it is.
 */
export const ownerRef = (branch: string, o: BranchOwner): string =>
  `refs/hmu/group-owner/${branch}/${part(o.project)}/${part(o.group)}`;

/** Make `ref` at `sha` when the remote has none; a ref that is there stays. */
async function putRef(git: Git, mirror: string, remote: string, sha: string, ref: string) {
  if ((await gitFailed(git.remote(mirror, remote, ref))) !== undefined) return;
  const e = await git.push(mirror, remote, sha, ref);
  if (e !== undefined && (await gitFailed(git.remote(mirror, remote, ref))) === undefined)
    throw noWord(e.why);
}

/** Make `branch` and its owner record from `base`, or find them made by this owner; false: it is another's. */
async function claim(
  git: Git,
  mirror: string,
  url: string,
  remote: string,
  base: string,
  branch: string,
  owner: BranchOwner,
): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  const record = ownerRef(branch, owner);
  const recorded = await gitFailed(git.remote(mirror, remote, record));
  if ((await gitFailed(git.remote(mirror, remote, ref))) !== undefined)
    return recorded !== undefined;
  // The record goes first: a Queue that stopped before the branch finds its record and the same
  // commit to make it from, and a branch is never there without the record of its maker.
  const from = recorded ?? (await gitFailed(git.base(mirror, url, base)));
  await putRef(git, mirror, remote, from, record);
  await putRef(git, mirror, remote, from, ref);
  return true;
}

/**
 * Make the branch of a group at `url` from `base`, and return the name it has. A branch that is
 * there is adopted only when its owner record names this project and this group (a Queue that
 * restarts finds its own again). A branch of that name without such a record belongs to another
 * project or to an earlier group, so the group gets a name that carries the project id instead.
 * Only the start of a group makes a branch; a landing never does (requireBranch).
 * The push names the absent ref as its lease, so two Queues cannot both make it.
 */
export async function ensureBranch(
  git: Git,
  mirror: string,
  url: string,
  base: string,
  branch: string,
  owner: BranchOwner,
): Promise<string> {
  const remote = await gitFailed(landingRemote(git, mirror, url));
  if (await claim(git, mirror, url, remote, base, branch, owner)) return branch;
  const code = branch.slice(branch.lastIndexOf("/") + 1);
  const own = groups.ownedBranchOf(owner.project, code);
  if (await claim(git, mirror, url, remote, base, own, owner)) return own;
  throw config(
    `The remote holds ${own} but not as this group's branch. A person removes or renames it.`,
  );
}
