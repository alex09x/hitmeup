/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Admitting joins to a replica of a from_join group (hitmeup-server
// fed/admission.rs): while a join waits, ask the owner for its fence (its
// log head now), signed for this request over this link; the store fences
// the joins pending when it was asked and admits each one once the replica
// has applied up to the fence. While the owner can't be reached, joins stay
// pending and see no history.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import type { ReplicaGroup } from "@hitmeup/store/src/project/replica.ts";
import { fenceAdmissions, pendingAdmission } from "@hitmeup/store/src/project/replica-admission.ts";
import { type AppState, now } from "../state.ts";
import { ownerAnswer } from "./answers.ts";
import { current } from "./keys.ts";
import { postSigned } from "./net.ts";
import { canonicalTarget } from "./replica.ts";

/** The [epoch, head] of a verified fence answer for replica `r` over the link the owner knows as `ownerLink`; throws unless it is exactly that. */
export function fenceOf(
  a: Record<string, unknown>,
  r: ReplicaGroup,
  ownerLink: string,
): [number, number] {
  if (a.project_id !== r.owner_project_id || a.group_id !== r.group_id || a.link_id !== ownerLink) {
    throw new Error("the fence is for another group or link");
  }
  const e = a.epoch;
  const h = a.head;
  if (
    typeof e === "number" &&
    Number.isInteger(e) &&
    e > 0 &&
    typeof h === "number" &&
    Number.isInteger(h) &&
    h >= 0
  ) {
    return [e, h];
  }
  throw new Error("the fence names no epoch and head");
}

/** Fence the joins waiting in replica `r`, if any; how many. */
export async function fencePending(st: AppState, db: ProjectDb, r: ReplicaGroup): Promise<number> {
  canonicalTarget(r);
  const g = { owner: r.owner_project_id, gid: r.group_id };
  // Asked for now: covers the joins pending up to here, not later ones.
  const upto = pendingAdmission(db, g);
  if (upto === null) return 0;
  const link = activeLink(db, r.owner_project_id);
  if (link === null || link.id !== r.link_id) throw new Error("the link is not active");
  const ownerLink = link.peer_link_id;
  if (ownerLink === null) throw new Error("the link has no peer link id");
  const t = now(st);
  const [keyId, seed] = current(db, t);
  const posted = await postSigned(
    st.egress,
    link.peer_url,
    r.owner_project_id,
    `groups/${r.group_id}/fence`,
    { from: db.projectId },
    keyId,
    seed,
    t,
  );
  const [epoch, head] = fenceOf(ownerAnswer(posted, link.peer_keys), r, ownerLink);
  return fenceAdmissions(db, link.id, g, epoch, head, upto);
}
