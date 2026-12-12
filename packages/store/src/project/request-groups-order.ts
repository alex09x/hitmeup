/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sequential work of a group (no Rust counterpart): its Requests are shaped
// and built one after another, and its Tickets land on a branch of the group,
// not on the repository base. A Request is held while its group waits for a
// person's approval, or while a Request before it in the group has not landed
// (it is done or cancelled: a Request is done when its last Ticket landed).
// A group starts (state `working`) when an approved group is swept; it then
// has its branch, named after its code. The Queue makes the branch on the
// remote from the base at that time (request-groups-branch.ts) and reports
// it made; until then no Request of the group is shaped or built. This module imports no other store module that writes, so the
// dispatch and the Queue can use it without a cycle.

import type { Database } from "bun:sqlite";
import { groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { projectPauseTx } from "./pause.ts";
import { consolidationOf, freeToChange } from "./request-groups-consolidation.ts";

const { branchOf } = groups;

interface Place {
  group_id: string;
  position: number;
  code: string;
  state: string;
  branch: string | null;
  branch_made_at: number | null;
}

const placeOf = (c: Database, requestId: string): Place | null =>
  c
    .query<Place, [string]>(
      `SELECT i.group_id AS group_id, i.position AS position, g.code AS code, g.state AS state,
              g.branch AS branch, g.branch_made_at AS branch_made_at
         FROM request_group_items i JOIN request_groups g ON g.id=i.group_id
        WHERE i.request_id=?1`,
    )
    .get(requestId);

/**
 * Why Request `requestId` may not start or go on yet, in words; null when it
 * is in no group or its turn has come. A Request of a group that is approved
 * or working waits until the Queue has made the group's branch from the base.
 */
export function heldByGroupTx(c: Database, requestId: string): string | null {
  const mine = placeOf(c, requestId);
  if (mine === null) return null;
  if (consolidationOf(c, mine.group_id) !== null)
    return `Group ${mine.code} waits for its group merge to land.`;
  if (mine.state === "proposed") return `Group ${mine.code} waits for a person's approval.`;
  if ((mine.state === "approved" || mine.state === "working") && mine.branch_made_at === null)
    return `Group ${mine.code}: its branch is not made from the base yet, so this Request waits.`;
  const before = c
    .query<{ code: string }, [string, number]>(
      `SELECT r.code AS code FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
        WHERE i.group_id=?1 AND i.position<?2 AND r.state NOT IN ('done','cancelled')
        ORDER BY i.position LIMIT 1`,
    )
    .get(mine.group_id, mine.position);
  return before === null
    ? null
    : `Group ${mine.code}: Request ${before.code} has not landed yet, so this one waits.`;
}

/**
 * The branch of the group Request `requestId` is in, once the Queue made it;
 * null when the Request is in no group or its group's branch is not made.
 * It reads only (it never starts a group).
 */
export function madeGroupBranch(db: ProjectDb, requestId: string): string | null {
  return read(db, (c) => {
    const p = placeOf(c, requestId);
    return p !== null && p.branch !== null && p.branch_made_at !== null ? p.branch : null;
  });
}

/** Start approved group `groupId`: it is in work and has its branch. Returns the branch. */
export function startGroupTx(c: Database, groupId: string, at: number): string {
  const g = c
    .query<{ code: string; state: string; branch: string | null }, [string]>(
      "SELECT code, state, branch FROM request_groups WHERE id=?1",
    )
    .get(groupId);
  if (g === null) throw new Error(`There is no group ${groupId}.`);
  const branch = g.branch ?? branchOf(g.code);
  if (g.state === "approved" || g.branch === null) {
    c.query(
      `UPDATE request_groups SET state=CASE WHEN state='approved' THEN 'working' ELSE state END,
              branch=?2, rev=rev+1, updated_at=?3 WHERE id=?1`,
    ).run(groupId, branch, at);
  }
  return branch;
}

/** Start every approved group of the project; how many started. */
export function startApprovedGroups(db: ProjectDb): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (projectPauseTx(tx) !== null) return 0;
      const ids = tx
        .query<{ id: string }, []>(
          `SELECT id FROM request_groups WHERE state='approved' AND ${freeToChange("id")} ORDER BY seq`,
        )
        .all();
      const at = now(db);
      for (const { id } of ids) startGroupTx(tx, id, at);
      return ids.length;
    }),
  );
}

/**
 * The branch the Tickets of Request `requestId` land on: its group's branch
 * (the group starts if it has not), or null when the Request is in no group.
 */
export function groupTargetTx(c: Database, requestId: string, at: number): string | null {
  const p = placeOf(c, requestId);
  if (p === null || p.state === "proposed") return null;
  return p.branch !== null && p.state !== "approved" ? p.branch : startGroupTx(c, p.group_id, at);
}
