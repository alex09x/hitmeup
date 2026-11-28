/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A page of a shared group's log for a linked project (hitmeup-store
// project/group_log.rs group_page).

import { write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { expireTx } from "./edits.ts";
import { liveNow } from "./expiry.ts";
import { syncTx } from "./group-directory.ts";
import { eventsTx, type GroupEvent } from "./group-log.ts";
import type { ProjectDb } from "./index.ts";

export interface GroupPage {
  epoch: number;
  head: number;
  entries: GroupEvent[];
}

/**
 * A page of `gid`'s log for link `linkId` at `now`, built in ONE
 * transaction: the same link instance is still active and shares the group
 * (checked here, after the caller's signature check); retention is settled
 * (a payload entry whose message is gone by the rule now is expired: its
 * deletion logged, its payload redacted); then epoch, head and entries are
 * read from that same snapshot. Null if the link doesn't (or no longer)
 * share it.
 */
export function groupPage(
  db: ProjectDb,
  linkId: string,
  gid: string,
  after: number,
  limit: number,
  now: number,
): GroupPage | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const shares =
        tx
          .query(
            `SELECT 1 FROM links l, shared_groups s
               WHERE l.id=?1 AND l.state='active' AND s.group_id=?2 AND EXISTS (
                 SELECT 1 FROM json_each(l.share_out) WHERE json_extract(value, '$.id') = ?2)`,
          )
          .get(linkId, gid) !== null;
      if (!shares) return null;
      // A seat change with no message after it reaches replicas too.
      syncTx(tx, gid, now);
      for (const e of eventsTx(tx, gid, after, limit)) {
        const payload = e.body !== null && e.kind !== "message.deleted";
        if (payload && e.message_id !== null && !liveNow(tx, e.message_id, now)) {
          expireTx(tx, e.message_id, now);
        }
      }
      const head = tx
        .query<{ epoch: number; head: number }, [string]>(
          "SELECT epoch, head FROM shared_groups WHERE group_id=?1",
        )
        .get(gid);
      if (head === null) return null;
      return { epoch: head.epoch, head: head.head, entries: eventsTx(tx, gid, after, limit) };
    }),
  );
}
