/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending a project's delegation outbox to its peers (hitmeup-server
// fed/delegation.rs): each due operation is signed and POSTed to the peer's
// `/fed/v1/{peer}/delegations`; only a signed acknowledgement of exactly
// that operation (applied, late or refused) marks it sent. A refused or late
// offer posts its refusal on the local Ticket.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { links } from "@hitmeup/store/src/project/links.ts";
import { workPeerAck, workPeerStart } from "@hitmeup/store/src/project/work-delegate-delivery.ts";
import { workPeerDue } from "@hitmeup/store/src/project/work-delegate-outbound.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { notify } from "../hub.ts";
import { type AppState, now } from "../state.ts";
import { refusalPost } from "../work/delegation.ts";
import { ownerAnswer } from "./answers.ts";
import { current } from "./keys.ts";
import { postSigned } from "./net.ts";

/** Deliver what is due in `db`'s delegation outbox. */
export async function pushAll(st: AppState, project: Project, db: ProjectDb): Promise<void> {
  let items: ReturnType<typeof workPeerDue>;
  try {
    items = workPeerDue(db, now(st));
  } catch (e) {
    console.warn("could not read delegation outbox:", e);
    return;
  }
  for (const item of items) {
    const t = now(st);
    try {
      if (!workPeerStart(db, item.seq, t)) continue;
    } catch (e) {
      console.warn("could not start delegation delivery:", e);
      continue;
    }
    let a: Record<string, unknown>;
    try {
      a = await deliver(st, db, item, t);
    } catch (e) {
      // It stays in the outbox and is sent again later.
      void e;
      continue;
    }
    const outcome = typeof a.outcome === "string" ? a.outcome : "late";
    const reason = typeof a.reason === "string" ? a.reason : null;
    const post =
      outcome === "refused" || outcome === "late"
        ? refusalPost(
            project,
            db,
            [
              item.link,
              typeof a.id === "string" ? a.id : "",
              typeof a.generation === "number" ? a.generation : 0,
            ],
            reason ?? "The peer no longer accepts this offer.",
            st.msgLimits,
            now(st),
          )
        : null;
    try {
      if (workPeerAck(db, item.seq, now(st), outcome, reason, post)) notify(st.hub, db.projectId);
    } catch (e) {
      console.warn("could not record delegation delivery:", e);
    }
  }
}

/** One outbox operation sent and acknowledged: the peer's signed answer. Throws why not. */
async function deliver(
  st: AppState,
  db: ProjectDb,
  item: { seq: number; link: string; body: string },
  t: number,
): Promise<Record<string, unknown>> {
  const link = links(db).find((l) => l.id === item.link && l.state === "active");
  if (link === undefined) throw new Error("The delegation link ended.");
  const remote = link.peer_link_id;
  if (remote === null) throw new Error("The peer has no link instance.");
  const body = JSON.parse(item.body) as Record<string, unknown>;
  body.from = db.projectId;
  body.to = link.peer_project_id;
  body.link = remote;
  body.op = item.seq;
  const [keyId, seed] = current(db, t);
  const posted = await postSigned(
    st.egress,
    link.peer_url,
    link.peer_project_id,
    "delegations",
    body,
    keyId,
    seed,
    t,
  );
  const a = ownerAnswer(posted, link.peer_keys);
  const known = a.outcome === "applied" || a.outcome === "late" || a.outcome === "refused";
  if (
    a.project !== link.peer_project_id ||
    a.link !== remote ||
    a.op !== item.seq ||
    a.id !== body.id ||
    a.generation !== body.generation ||
    !known
  ) {
    throw new Error("The peer did not acknowledge this delegation operation.");
  }
  return a;
}
