/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue lands the group merge Run's result (no Rust counterpart). The
// server lists the finished merges of the Queue's repository; each is a merge
// commit the Run kept in the store under its Run ref. The Queue is the only
// one that pushes a group branch, and only as a fast-forward with a lease on
// the head the Run started from:
//   - the commit is taken from the Run ref and its parents must be exactly
//     [old head, base commit] (its tree is not looked at: a tree equal to the
//     old head's is a valid merge);
//   - the remote branch is read; if it is still the old head, the commit is
//     pushed with a lease on it and the branch is read back: `landed`;
//   - if the branch is no longer at the old head (also when the lease push is
//     refused because it moved), nothing more is pushed: `stale`, the Run is
//     repeated and no attempt is counted;
//   - wrong parents, or a push the remote refused for another reason, are
//     `refused` with the reason (one failed attempt).
// A conflict that the sync between landings finds is reported here too, so a
// merge Run is wanted with no Ticket waiting.

import { ClientError } from "@hitmeup/client";
import {
  GROUP_CONFLICT_PATHS_MAX,
  GROUP_MERGE_REASON_MAX,
  type GroupMergeLanding,
  GroupMergeReady,
} from "@hitmeup/proto";
import type { Failure } from "./failure.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { checkBinding } from "./queue-cleanup.ts";
import { field, git_, noWord } from "./queue-job.ts";
import type { RunnerConfig } from "./runner-config.ts";
import type { Git } from "./runner-git.ts";
import { transport } from "./runner-git-author.ts";
import { landingRemote } from "./runner-git-folder.ts";
import { updateBase } from "./runner-git-merge.ts";
import { useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

/** What the Queue needs of the server to land merges: a signed-in call and the routes' root. */
export interface Landing {
  cfg: RunnerConfig;
  state: string;
  repo: string;
  root: string;
  call: (path: string, body: unknown) => Promise<Obj>;
  say: (text: string) => void;
}

/** A server that predates the route has nothing to do here: its router says so as an API error or a bare 404. */
export const unknownRoute = (e: unknown) =>
  e instanceof ClientError &&
  (e.server?.code === "not_found" ||
    (e.kind === "protocol" &&
      e.detail.startsWith("HTTP 404 ") &&
      e.detail.endsWith("without an error body")));

/** A merge that was landed: its group, the group branch and the base it was merged from. */
export interface LandedMerge {
  code: string;
  branch: string;
  base: string;
}

export const clip = (why: string) =>
  line(why, GROUP_MERGE_REASON_MAX - 1)
    .slice(0, GROUP_MERGE_REASON_MAX)
    .replace(/[\uD800-\uDBFF]$/, "") || "the merge was refused";

/** The decision about one finished merge, before it is reported. */
type Decision = { status: "landed" } | { status: "stale" } | { status: "refused"; reason: string };

/** The parents of commit `sha` in the store, in order. */
async function parentsOf(git: Git, m: string, sha: string): Promise<string[]> {
  const out = await git.ok(m, ["rev-list", "--parents", "-n", "1", "--end-of-options", sha]);
  return out.split(/\s+/).slice(1);
}

/** Take the commit from its Run ref and check its parents; the reason when it is not what the Run reported. */
async function checked(git: Git, m: string, r: GroupMergeReady): Promise<string | undefined> {
  try {
    // The Run ref is a ref of the project's own store, never of the remote.
    await git.fetchCommit(m, m, r.ref, r.head_sha);
  } catch (e) {
    return `The merge commit ${r.head_sha} is not in the Queue's store under ${r.ref}: ${(e as Error).message}`;
  }
  if (r.consolidation === true && r.head_sha === r.old_head) {
    if (await git_(git.contains(m, r.base_sha, r.head_sha))) return undefined;
    return "The target branch does not contain the source branch commit.";
  }
  const parents = await git_(parentsOf(git, m, r.head_sha));
  if (parents.length === 2 && parents[0] === r.old_head && parents[1] === r.base_sha)
    return undefined;
  return `The merge commit ${r.head_sha} has parents [${parents.join(", ")}], not [${r.old_head}, ${r.base_sha}] (the group head the Run started from and the base commit).`;
}

/** Push the merge to the group branch as a fast-forward with a lease on the old head; the decision. */
async function decide(git: Git, m: string, url: string, r: GroupMergeReady): Promise<Decision> {
  const bad = await checked(git, m, r);
  if (bad !== undefined) return { status: "refused", reason: clip(bad) };
  const remote = await git_(landingRemote(git, m, url));
  const ref = `refs/heads/${r.branch}`;
  const at0 = await git_(git.remote(m, remote, ref));
  // An earlier pass pushed it and the report was lost: it is landed.
  if (at0 === r.head_sha && r.old_head !== r.head_sha) return { status: "landed" };
  if (
    r.consolidation === true &&
    (await git_(git.remote(m, remote, `refs/heads/${r.base}`))) !== r.base_sha
  )
    return { status: "stale" };
  if (at0 === r.head_sha) return { status: "landed" };
  // The branch moved after the Run started (or is gone): nothing is pushed; the Run is repeated.
  if (at0 !== r.old_head) return { status: "stale" };
  const pushed = await updateBase(git, m, remote, r.branch, r.old_head, r.head_sha);
  if (pushed?.credentials) throw noWord(pushed.why);
  const now = await git_(git.remote(m, remote, ref));
  if (now === r.head_sha) return { status: "landed" };
  // The lease refused it because the branch moved: not a failed attempt.
  if (now !== r.old_head) return { status: "stale" };
  if (pushed?.refused === true) return { status: "refused", reason: clip(pushed.why) };
  throw noWord(
    pushed?.why ?? `The remote does not hold the merge of ${r.base} into ${r.branch} yet.`,
  );
}

/** Land the finished merge `r`, report what became of it; the landed merge, if it was landed. */
async function landOne(
  o: Landing,
  git: Git,
  m: string,
  url: string,
  r: GroupMergeReady,
): Promise<LandedMerge | undefined> {
  const d = await decide(git, m, url, r);
  const landing: GroupMergeLanding =
    d.status === "refused"
      ? { status: "refused", head_sha: r.head_sha, reason: d.reason }
      : { status: d.status, head_sha: r.head_sha };
  await o.call(`${o.root}/merges/${encodeURIComponent(r.group)}/landing`, {
    repo: o.repo,
    landing,
  });
  if (d.status === "landed") o.say(`${r.group}: ${r.base} is merged into ${r.branch}`);
  else if (d.status === "stale")
    o.say(
      `${r.group}: ${r.branch} moved since the merge Run started; nothing is pushed, the Run is repeated`,
    );
  else o.say(`${r.group}: the merge into ${r.branch} is refused: ${d.reason}`);
  return d.status === "landed" ? { code: r.group, branch: r.branch, base: r.base } : undefined;
}

/** Where the Queue's Git work on a repository is done: its Git, the store and the remote's address. */
export interface Place {
  git: Git;
  m: string;
  url: string;
}

/**
 * Land the finished group merges of the Queue's repository on their group branches; `after` is
 * called for each merge that was landed, once its landing is reported (the Queue measures how far
 * the branch is behind the base then). A merge whose landing could not be decided now (Git or the
 * server did not answer) is left for the next pass. A server without the merge routes lists none,
 * quietly. How many were landed.
 */
export async function landMerges(
  o: Landing,
  after: (done: LandedMerge, at: Place) => Promise<void>,
): Promise<number> {
  let reply: Obj;
  try {
    reply = await o.call(`${o.root}/merges`, { repo: o.repo });
  } catch (e) {
    if (unknownRoute(e)) return 0;
    throw e;
  }
  const listed = at(reply, "items");
  const items = (Array.isArray(listed) ? listed : []).flatMap((x) => {
    const v = GroupMergeReady.safeParse(x);
    return v.success ? [v.data] : [];
  });
  if (items.length === 0) return 0;
  const bound = at(reply, "repo");
  checkBinding(o.cfg, { repo: bound });
  const url = field(bound, "url");
  const git = transport(o.cfg.git_env);
  const m = await git_(useStore(git, o.cfg, o.state, field(bound, "name")));
  let landed = 0;
  for (const r of items) {
    try {
      const done = await landOne(o, git, m, url, r);
      if (done === undefined) continue;
      landed += 1;
      if (r.consolidation !== true) await after(done, { git, m, url });
    } catch (e) {
      if ((e as Failure).errorCode === "client.test") throw e;
      o.say(
        `${r.group}: the merge into ${r.branch} is not landed now: ${line((e as Error).message, 600)}`,
      );
    }
  }
  return landed;
}

/**
 * Tell the server that the base does not merge into the made branch `branch` of group `code`,
 * so a merge Run is wanted with no Ticket waiting. Said, never fatal; a server without the
 * route is skipped quietly. The server treats a repeated report as no change.
 */
export async function reportSyncConflict(
  o: Landing,
  code: string,
  base: string,
  branch: string,
  paths: string[],
): Promise<void> {
  const named = paths.filter((p) => p !== "" && p.length <= 500).slice(0, GROUP_CONFLICT_PATHS_MAX);
  try {
    await o.call(`${o.root}/branches/${encodeURIComponent(code)}/conflict`, {
      repo: o.repo,
      base,
      branch,
      paths: named,
    });
  } catch (e) {
    if ((e as Failure).errorCode === "client.test") throw e;
    if (!unknownRoute(e))
      o.say(
        `${code}: the conflict of ${base} with ${branch} is not reported: ${line((e as Error).message, 600)}`,
      );
  }
}
