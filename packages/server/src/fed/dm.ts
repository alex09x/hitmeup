/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// DMs across a link, the opening side and the authority's pushes
// (hitmeup-server fed/dm.rs):
// - `dm:@alias/name`: the peer resolves its member's name (a signed answer
//   to this request); this project records the DM and keeps it (its
//   authority); a DM opened before is found in messaging/propose.ts;
// - the authority's outbox: each creation and deletion, pushed signed to
//   the peer, counted as delivered only on the peer's signed answer to that
//   request naming this thread and message.

import { ApiError } from "@hitmeup/proto";
import { fedDm, recordFedDm } from "@hitmeup/store/src/project/fed-dm.ts";
import {
  dmOutboxDropInactive,
  dmOutboxFailed,
  dmOutboxPending,
  dmOutboxSent,
  dmPush,
  type Pending,
} from "@hitmeup/store/src/project/fed-dm-outbox.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { activeLink, activeLinkBy } from "@hitmeup/store/src/project/links.ts";
import type { Principal } from "@hitmeup/store/src/project/principals.ts";
import { addressed } from "../messaging/propose.ts";
import { type AppState, now } from "../state.ts";
import { ownerAnswer } from "./answers.ts";
import { canonicalId, current } from "./keys.ts";
import { Failed, postSigned } from "./net.ts";

/** Outbox entries pushed per project and round. */
const BATCH = 50;

const refused = (why: string) => new ApiError("feature.unavailable", why);

/** A new DM of `me` with `name` of the project linked as `alias`, resolved by the peer now: its local thread. */
export async function openDm(
  st: AppState,
  db: ProjectDb,
  me: Principal,
  alias: string,
  name: string,
): Promise<string> {
  const missing = () => ApiError.addressNotFound(`@${alias}/${name}`);
  const link = activeLinkBy(db, alias);
  if (link === null) throw missing();
  if (!link.allow_dm)
    throw refused("DMs aren't allowed over this link (both projects must allow them).");
  const t = now(st);
  const [keyId, seed] = current(db, t);
  let posted: Awaited<ReturnType<typeof postSigned>>;
  try {
    posted = await postSigned(
      st.egress,
      link.peer_url,
      link.peer_project_id,
      "dms/resolve",
      { from: db.projectId, to: name },
      keyId,
      seed,
      t,
    );
  } catch (e) {
    const why = (e as Error).message;
    if (why.includes(" answered 404")) throw missing();
    throw refused(`The other project didn't answer: ${why}`);
  }
  let a: Record<string, unknown>;
  try {
    a = ownerAnswer(posted, link.peer_keys);
  } catch (e) {
    throw refused((e as Error).message);
  }
  const ok =
    a.project_id === link.peer_project_id &&
    link.peer_link_id !== null &&
    a.link_id === link.peer_link_id &&
    typeof a.name === "string" &&
    a.name.toLowerCase() === name.toLowerCase();
  const id =
    typeof a.principal_id === "string" && canonicalId(a.principal_id) ? a.principal_id : null;
  if (!ok || id === null) throw missing();
  return recordFedDm(db, link.id, me.id, { id, name }, null, t).thread_id;
}

/** Push one outbox entry; whether the peer acknowledged it. */
async function pushOne(st: AppState, db: ProjectDb, p: Pending): Promise<boolean> {
  const t = now(st);
  const dm = fedDm(db, p.thread_id);
  if (dm === null) throw new Failed("the DM is gone");
  const link = activeLink(db, dm.peer_project_id);
  if (link === null || link.id !== dm.link_id || !link.allow_dm) {
    throw new Failed("the DM's link is not active or allows no DMs");
  }
  const ownerLink = link.peer_link_id;
  if (ownerLink === null) throw new Failed("the link has no peer link id");
  const push = dmPush(db, p, t);
  if (push === null) {
    // Its message is no longer live: its deletion follows.
    dmOutboxSent(db, p.pos, t);
    return false;
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(push);
  } catch {
    throw new Failed("a push is not JSON");
  }
  if (p.kind === "created") {
    const msg = ((body.entry as Record<string, unknown>)?.message ?? {}) as Record<string, unknown>;
    msg.addressed = typeof msg.body === "string" && addressed(msg.body, link.alias, dm.remote_name);
  }
  body.from = db.projectId;
  // The peer takes it only over this very link instance.
  body.link = ownerLink;
  const [keyId, seed] = current(db, t);
  const posted = await postSigned(
    st.egress,
    link.peer_url,
    link.peer_project_id,
    `dms/${p.thread_id}/deliver`,
    body,
    keyId,
    seed,
    t,
  );
  let a: Record<string, unknown>;
  try {
    a = ownerAnswer(posted, link.peer_keys);
  } catch (e) {
    throw new Failed((e as Error).message);
  }
  const exact =
    a.project_id === link.peer_project_id &&
    a.link_id === ownerLink &&
    a.thread === p.thread_id &&
    a.message_id === p.message_id &&
    a.kind === p.kind;
  if (!exact) throw new Failed("the acknowledgment is for another DM entry");
  dmOutboxSent(db, p.pos, t);
  return true;
}

/** Push `db`'s due DM copies: per DM in order, DMs fairly, what a revoked link no longer carries dropped first; how many were taken. */
export async function pushDms(st: AppState, db: ProjectDb): Promise<number> {
  const t = now(st);
  try {
    dmOutboxDropInactive(db, t);
  } catch (e) {
    console.warn("DM copies of inactive links not dropped:", e);
  }
  let n = 0;
  for (const p of dmOutboxPending(db, BATCH, t)) {
    try {
      if (await pushOne(st, db, p)) n += 1;
    } catch (e) {
      const f = e instanceof Failed ? e : new Failed(e instanceof Error ? e.message : String(e));
      try {
        dmOutboxFailed(
          db,
          p.pos,
          f.why,
          f.retryAfterS === null ? null : f.retryAfterS * 1000,
          now(st),
        );
      } catch {
        // Tried again on the next pass.
      }
    }
  }
  return n;
}
