/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A group whose PR is behind its base (no Rust counterpart): the refused merge
// is reported with its reason, and the sync step brings the branch up to date
// by GitHub's update-branch. update-branch is asynchronous (202), so `synced`
// is reported only when the PR's head on GitHub and the group branch on the
// remote are both a new commit; until then the step stays pending and no merge
// is made. A head that already moved (a restart) is reported without a second
// update-branch call.

import { MergeRefused } from "./github-group.ts";
import { line } from "./msgfmt.ts";
import type { EndIo, Job } from "./queue-end.ts";

type Send = (body: Record<string, unknown>) => Promise<void>;

/** Report a refused merge; false when `e` is not a refusal (the caller throws it). */
export async function reportRefusal(io: EndIo, j: Job, send: Send, e: unknown): Promise<boolean> {
  if (!(e instanceof MergeRefused) || j.head === null) return false;
  const { base } = await io.git.heads(j.branch);
  await send({
    kind: "merge_refused",
    head: j.head,
    base_sha: base,
    reason: e.reason,
    detail: e.detail,
  });
  io.say(`${j.code}: the merge was refused (${e.reason}): ${line(e.detail, 300)}`);
  return true;
}

/** One pass of the sync step; true when something was reported. */
export async function syncStep(io: EndIo, j: Job, send: Send): Promise<boolean> {
  const old = j.sync?.old_head ?? j.head;
  if (old === null || j.pr_number === null) return false;
  const wait = (why: string): false => {
    io.say(`${j.code}: ${why}; the sync waits, nothing is merged`);
    return false;
  };
  const synced = async (head: string): Promise<boolean> => {
    await send({ kind: "synced", head });
    io.say(`${j.code}: the branch is up to date at ${head.slice(0, 12)}`);
    return true;
  };
  const pr = await io.github.findOpenPull(j.branch);
  if (pr === undefined) return wait("the group's PR is not open");
  const heads = await io.git.heads(j.branch);
  if (pr.headSha !== old) {
    // Moved already (update-branch ran before a restart): only the proof is needed.
    if (heads.head === pr.headSha) return synced(pr.headSha);
    return wait("the PR head moved but the group branch on the remote has not");
  }
  if (heads.head !== old) return wait("the group branch on the remote is not the old head");
  let r: Awaited<ReturnType<EndIo["github"]["updateBranch"]>>;
  try {
    r = await io.github.updateBranch(pr.number, old);
  } catch (e) {
    return wait(`update-branch failed: ${line((e as Error).message, 300)}`);
  }
  if (r.result === "moved") return wait("the PR head is not the old head any more");
  if (r.result === "conflict") {
    const paths = (await io.git.conflicts?.(heads.base, old).catch(() => [])) ?? [];
    await send({ kind: "sync_conflict", paths: paths.slice(0, 200) });
    io.say(`${j.code}: the base does not merge into the branch: ${line(r.detail, 300)}`);
    return true;
  }
  // Accepted (202): the new head must be seen on GitHub and on the remote branch.
  const after = await io.github.findOpenPull(j.branch);
  const now = await io.git.heads(j.branch);
  if (after !== undefined && after.headSha !== old && now.head === after.headSha) {
    return synced(after.headSha);
  }
  return wait("update-branch is accepted but the new head is not visible yet");
}
