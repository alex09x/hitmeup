/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups of Requests, the writes that change who is in a group (no Rust
// counterpart): move a Request to another group, or take it out into a group
// of its own. A group takes a Request while it is proposed, approved or
// working; a group in work (working and later) never gives one up. A group that loses its last
// Request is removed. Only a person who owns or administers the project may,
// checked in the transaction.

import type { Database } from "bun:sqlite";
import { ulid } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupIdOfTx, groupTx, type RequestGroup } from "./request-groups.ts";
import { requireFreeGroupTx } from "./request-groups-consolidation.ts";
import {
  addItemTx,
  groupableTx,
  insertGroupTx,
  notInWork,
  takesNew,
  touchTx,
  withinMaxTx,
} from "./request-groups-write.ts";
import { atRev, requestTx } from "./work.ts";
import { rule } from "./work-sender.ts";
import { adminTx } from "./work-setup.ts";

/** The group `key` names, or a refusal. */
function existing(c: Database, key: string): RequestGroup {
  const g = groupTx(c, key);
  if (g === null) throw rule(`There is no group ${key}.`);
  return g;
}

/** Take Request `requestId` out of group `from`: the group is removed when it is left empty. */
function leaveTx(c: Database, from: RequestGroup, requestId: string, at: number): void {
  c.query("DELETE FROM request_group_items WHERE request_id=?1").run(requestId);
  if (from.requests.length <= 1) {
    c.query("DELETE FROM request_groups WHERE id=?1").run(from.id);
  } else {
    touchTx(c, from.id, at);
  }
}

/**
 * Move Request `key` into group `to` (id or code), with `reason`. The Request
 * may be in another group or in none yet; the group it leaves may not be in
 * work, `to` must take Requests (proposed, approved or working), and `to` may not grow beyond the project's maximum. `ifRev` is the revision of
 * `to` the caller saw. Returns `to` as it is now.
 */
export function moveToGroup(
  db: ProjectDb,
  key: string,
  to: string,
  reason: string | null,
  ifRev: number | null,
  by: string,
): RequestGroup {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const r = groupableTx(tx, key);
      const target = existing(tx, to);
      if (ifRev !== null) atRev(target.rev, ifRev);
      const fromId = groupIdOfTx(tx, r.id);
      if (fromId === target.id) throw rule(`Request ${r.code} is already in group ${target.code}.`);
      const from = fromId === null ? null : existing(tx, fromId);
      if (from !== null) requireFreeGroupTx(tx, from);
      requireFreeGroupTx(tx, target);
      if (from !== null) notInWork(from);
      takesNew(target);
      withinMaxTx(tx, target.code, target.requests.length + 1);
      const at = now(db);
      if (from !== null) leaveTx(tx, from, r.id, at);
      addItemTx(
        tx,
        target.id,
        r.id,
        reason ?? `Moved here by a person${from === null ? "" : ` from ${from.code}`}.`,
        by,
        at,
      );
      touchTx(tx, target.id, at);
      return existing(tx, target.id);
    }),
  );
}

/**
 * Take Request `key` out of its group into a new group of its own (in the
 * state the approval setting gives a new group). The group it leaves may not
 * be in work and must hold other Requests (alone, it is a group of its own
 * already). `ifRev` is the revision of the group it leaves. Returns the new group.
 */
export function takeOutOfGroup(
  db: ProjectDb,
  key: string,
  reason: string | null,
  ifRev: number | null,
  by: string,
): RequestGroup {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const r = requestTx(tx, key);
      if (r === null) throw rule(`There is no Request ${key}.`);
      const fromId = groupIdOfTx(tx, r.id);
      if (fromId === null) throw rule(`Request ${r.code} is in no group.`);
      const from = existing(tx, fromId);
      requireFreeGroupTx(tx, from);
      if (ifRev !== null) atRev(from.rev, ifRev);
      notInWork(from);
      if (from.requests.length <= 1) {
        throw rule(`Request ${r.code} is alone in group ${from.code} already.`);
      }
      const at = now(db);
      const why = reason ?? `Taken out of ${from.code} by a person.`;
      leaveTx(tx, from, r.id, at);
      const made = insertGroupTx(tx, why, ulid(), from.batch_id, by, at);
      addItemTx(tx, made.id, r.id, why, by, at);
      return existing(tx, made.id);
    }),
  );
}
