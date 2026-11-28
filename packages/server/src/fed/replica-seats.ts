/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending a replica's seat list to the group's owner (hitmeup-server
// fed/replica_seats.rs). The list is kept before it is sent, resent exactly
// until the owner acknowledges it, and counted as delivered only on the
// owner's signed answer to THIS request naming this link, group, epoch and
// body digest. A new list goes when the roster here changed, or when the
// owner's pages show a seat generation the last acknowledgment didn't carry.

import { createHash } from "node:crypto";
import { canonicalJson } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import type { ReplicaGroup } from "@hitmeup/store/src/project/replica.ts";
import {
  ackSeatList,
  beginSeatList,
  replicaSeatList,
  seatPublisher,
} from "@hitmeup/store/src/project/replica-seats.ts";
import { type AppState, now } from "../state.ts";
import { ownerAnswer } from "./answers.ts";
import { current } from "./keys.ts";
import { postSigned } from "./net.ts";
import { canonicalTarget } from "./replica.ts";

/**
 * The owner's seat generation in a verified acknowledgment of list `epoch`
 * for replica `r` over the link the owner knows as `ownerLink`; throws
 * unless it acknowledges exactly that.
 */
export function acknowledged(
  ack: Record<string, unknown>,
  r: ReplicaGroup,
  ownerLink: string,
  epoch: number,
  digest: string,
): number {
  const exact =
    ack.project_id === r.owner_project_id &&
    ack.group_id === r.group_id &&
    ack.link_id === ownerLink &&
    ack.epoch === epoch &&
    ack.digest === digest;
  if (!exact) throw new Error("the acknowledgment is not for this list");
  // 0: the owner doesn't know the generation it was applied in (an older list): taken, but sent again.
  const gen = ack.gen;
  if (typeof gen !== "number" || !Number.isInteger(gen) || gen < 0) {
    throw new Error("the acknowledgment carries no seat generation");
  }
  return gen;
}

/** The canonical list of `db`'s members in replica `r`, and its digest. */
function listOf(db: ProjectDb, r: ReplicaGroup): [unknown[], string] {
  const seats = replicaSeatList(db, r.local_group_id).map((s) => ({
    id: s.remote_id,
    name: s.name,
    roles: s.roles,
  }));
  return [seats, createHash("sha256").update(canonicalJson(seats)).digest("hex")];
}

/** Send the owner of replica `r` the list in flight, or a new one when one is due; whether one was acknowledged now. */
export async function sendSeats(st: AppState, db: ProjectDb, r: ReplicaGroup): Promise<boolean> {
  canonicalTarget(r);
  const g = { owner: r.owner_project_id, gid: r.group_id };
  const p = seatPublisher(db, g, r.link_id);
  if (p === null) return false;
  const [seats, digest] = listOf(db, r);
  const fresh = (epoch: number): [number, string] | null => {
    const body = canonicalJson({ from: db.projectId, epoch, seats });
    return beginSeatList(db, g, r.link_id, epoch, body, digest) ? [epoch, body] : null;
  };
  let next: [number, string] | null;
  if (p.pending !== null) {
    // The list in flight goes again, byte for byte, while it is still the roster here;
    // the roster changed: a fresh list under a higher epoch, never other content under the old one.
    next =
      p.pending.digest === digest ? [p.pending.epoch, p.pending.body] : fresh(p.pending.epoch + 1);
  } else if (p.owner_gen === 0) {
    // No delegation (as the owner's pages show): nothing to send.
    next = null;
  } else if (p.acked_digest === digest && p.acked_gen === p.owner_gen) {
    // Taken already, in the owner's current seat generation.
    next = null;
  } else next = fresh(Math.max(p.acked_epoch, p.owner_epoch) + 1);
  if (next === null) return false;
  const [epoch, body] = next;
  const link = activeLink(db, r.owner_project_id);
  if (link === null || link.id !== r.link_id) throw new Error("the link is not active");
  const ownerLink = link.peer_link_id;
  if (ownerLink === null) throw new Error("the link has no peer link id");
  const t = now(st);
  const [keyId, seed] = current(db, t);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error("a kept list is not JSON");
  }
  const posted = await postSigned(
    st.egress,
    link.peer_url,
    r.owner_project_id,
    `groups/${r.group_id}/seats`,
    value,
    keyId,
    seed,
    t,
  );
  const ack = ownerAnswer(posted, link.peer_keys);
  const ownerGen = acknowledged(ack, r, ownerLink, epoch, posted.digest);
  return ackSeatList(db, g, link.id, epoch, ownerGen);
}
