/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The delete_branch step of a group's end (no Rust counterpart): a group whose
// Requests were all cancelled and that has no PR leaves its branch on the
// remote; the Queue deletes it through the prune path and reports
// branch_deleted. Only a branch of the group form is ever deleted, never the
// base. A failed delete throws, so the server gives the job again next pass;
// a branch that is already gone is reported the same way.

import { groups } from "@hitmeup/proto";
import { type EndIo, type Job, report } from "./queue-end.ts";

/** Delete the group's branch and report it; false when the branch is refused (nothing is deleted). */
export async function deleteGroupBranch(io: EndIo, j: Job, base: string): Promise<boolean> {
  if (j.branch === base || !groups.GROUP_BRANCH.test(j.branch)) {
    io.say(`${j.code}: ${j.branch} is not a group branch; it is not deleted`);
    return false;
  }
  if (io.git.deleteBranch === undefined) return false;
  await io.git.deleteBranch(j.branch);
  await report(io, j, { kind: "branch_deleted" });
  io.say(`${j.code}: the group branch ${j.branch} is deleted`);
  return true;
}
