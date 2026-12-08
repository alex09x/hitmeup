/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Telling the peer that we revoked a link: the notice is in the project
// database (link_revoke_outbox) from the moment of the revoke, and is signed
// and POSTed to the peer's `links/revoke` until it answers. A peer that has no
// such link any more (404) has nothing left to end: the notice is settled.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import {
  revokeDue,
  revokeFailed,
  revokeSent,
  revokeStart,
} from "@hitmeup/store/src/project/link-revoke-outbox.ts";
import { notify } from "../hub.ts";
import { type AppState, now } from "../state.ts";
import { current } from "./keys.ts";
import { Failed, postSigned } from "./net.ts";

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Deliver the revoke notices that are due in `db`. */
export async function pushRevokes(st: AppState, db: ProjectDb): Promise<void> {
  let due: ReturnType<typeof revokeDue>;
  try {
    due = revokeDue(db, now(st));
  } catch (e) {
    console.warn("could not read link revoke outbox:", e);
    return;
  }
  for (const link of due) {
    try {
      if (!revokeStart(db, link.id, now(st))) continue;
    } catch (e) {
      console.warn("could not start link revoke delivery:", e);
      continue;
    }
    try {
      const t = now(st);
      const [keyId, seed] = current(db, t);
      await postSigned(
        st.egress,
        link.peer_url,
        link.peer_project_id,
        "links/revoke",
        { from: db.projectId, link: link.id },
        keyId,
        seed,
        t,
      );
      revokeSent(db, link.id, now(st));
      notify(st.hub, db.projectId);
    } catch (e) {
      const f = e instanceof Failed ? e : new Failed(why(e));
      try {
        // A peer that does not know the link needs no notice.
        if (/ answered 404 /.test(f.why)) revokeSent(db, link.id, now(st));
        else
          revokeFailed(
            db,
            link.id,
            f.why,
            f.retryAfterS === null ? null : f.retryAfterS * 1000,
            now(st),
          );
      } catch (x) {
        console.warn("could not record link revoke delivery:", x);
      }
    }
  }
}
