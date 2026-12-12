/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups of Requests, the writes that make and approve them (no Rust
// counterpart). A decision makes groups: a group is `proposed` when the
// project requires a person's approval and `approved` when it does not; a
// person who owns or administers the project approves a proposed one. No
// group holds more Requests than the effective `group_max_issues`, and a
// Request is in at most one group. The rights are checked in the transaction
// of each write.

import type { Database } from "bun:sqlite";
import { groups, ulid } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupIdOfTx, groupTx, type RequestGroup } from "./request-groups.ts";
import { effectiveTx } from "./settings.ts";
import { atRev, type Request, requestTx } from "./work.ts";
import { rule } from "./work-sender.ts";
import { adminTx } from "./work-setup.ts";

/** One group a decision makes: Requests (ids or codes, in order) and the reason. */
export interface NewGroup {
  requests: string[];
  reason: string;
}

/** The state a new group starts in: a person's approval is awaited only when the project requires it. */
export const startStateTx = (c: Database): groups.GroupState =>
  effectiveTx(c, "groups_need_approval") ? "proposed" : "approved";

/** The most Requests one group of the project holds now. */
export const maxSizeTx = (c: Database): number => effectiveTx(c, "group_max_issues");

/** Refuse a change of a group that is in work. */
export function notInWork(g: { code: string; state: groups.GroupState }): void {
  if (groups.inWork(g.state)) {
    throw rule(
      `Group ${g.code} is in work (${g.state}): its Requests can no longer change. Wait until it is done.`,
    );
  }
}

/** Refuse a new Request in a group that no longer takes any (`group_review` and later). */
export function takesNew(g: { code: string; state: groups.GroupState }): void {
  if (!groups.takesRequests(g.state)) {
    throw rule(
      `Group ${g.code} is in ${g.state}: it takes no new Requests. Only a proposed, approved or working group does.`,
    );
  }
}

/** Refuse a group of `n` Requests when the project allows fewer. */
export function withinMaxTx(c: Database, code: string, n: number): void {
  const max = maxSizeTx(c);
  if (n > max) {
    throw rule(
      `Group ${code} would hold ${n} Requests: the project allows at most ${max} per group (group_max_issues).`,
    );
  }
}

/** Insert a group at the next sequence number (state per the approval setting) and return its id and code. */
export function insertGroupTx(
  c: Database,
  reason: string,
  decisionId: string,
  batch: string | null,
  by: string,
  at: number,
): { id: string; code: string } {
  const seq =
    (c.query<{ n: number | null }, []>("SELECT max(seq) AS n FROM request_groups").get()?.n ?? 0) +
    1;
  const id = ulid();
  const code = `g${seq}`;
  c.query(
    `INSERT INTO request_groups(id, seq, code, state, reason, decision_id, batch_id, created_at,
        created_by, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?8)`,
  ).run(id, seq, code, startStateTx(c), reason, decisionId, batch, at, by);
  return { id, code };
}

/** Put Request `requestId` last in group `groupId`, with `reason` (it must be in no group). */
export function addItemTx(
  c: Database,
  groupId: string,
  requestId: string,
  reason: string,
  by: string,
  at: number,
): void {
  const pos =
    (c
      .query<{ n: number | null }, [string]>(
        "SELECT max(position) AS n FROM request_group_items WHERE group_id=?1",
      )
      .get(groupId)?.n ?? 0) + 1;
  c.query(
    `INSERT INTO request_group_items(request_id, group_id, position, reason, added_at, added_by)
       VALUES (?1,?2,?3,?4,?5,?6)`,
  ).run(requestId, groupId, pos, reason, at, by);
}

/** The revision of group `groupId` goes up (its Requests or state changed). */
export const touchTx = (c: Database, groupId: string, at: number): void => {
  c.query("UPDATE request_groups SET rev=rev+1, updated_at=?2 WHERE id=?1").run(groupId, at);
};

/** The Request `key` names, when it may be in a group: work on it can go on and it does not wait for a person's approval. */
export function groupableTx(c: Database, key: string): Request {
  const r = requestTx(c, key);
  if (r === null) throw rule(`There is no Request ${key}.`);
  if (r.state === "done" || r.state === "cancelled") {
    throw rule(`Request ${r.code} is ${r.state}: it cannot be grouped.`);
  }
  if (r.approval === "pending" || r.approval === "rejected") {
    throw rule(
      `Request ${r.code} waits for a person's approval (or was rejected): decide it first.`,
    );
  }
  return r;
}

/** A Request that may join a group: groupable and in no group. Returns its id. */
export function joinableTx(c: Database, key: string): string {
  const r = groupableTx(c, key);
  const g = groupIdOfTx(c, r.id);
  if (g !== null) {
    throw rule(
      `Request ${r.code} is already in group ${groupTx(c, g)?.code ?? g}: move it instead.`,
    );
  }
  return r.id;
}

/**
 * Make the groups of a decision (no rights check: for the server's own
 * deciders and `createGroups`). All or none: a group that is too large, a
 * Request that is unknown, named twice or already in a group refuses the
 * whole decision.
 */
export function createGroupsTx(
  c: Database,
  batch: string | null,
  decision: NewGroup[],
  by: string,
  at: number,
): RequestGroup[] {
  if (decision.length === 0) throw rule("A decision makes at least one group.");
  if (batch !== null && c.query("SELECT 1 FROM intake_batches WHERE id=?1").get(batch) === null) {
    throw rule(`There is no batch ${batch}.`);
  }
  const decisionId = ulid();
  const seen = new Set<string>();
  const made: string[] = [];
  for (const [i, g] of decision.entries()) {
    const ids = g.requests.map((k) => joinableTx(c, k));
    for (const id of ids) {
      if (seen.has(id)) throw rule("A Request is named twice in one decision.");
      seen.add(id);
    }
    if (g.reason.trim() === "") throw rule(`Group ${i + 1} of the decision needs a reason.`);
    if (ids.length === 0) throw rule(`Group ${i + 1} of the decision has no Requests.`);
    withinMaxTx(c, `${i + 1} of the decision`, ids.length);
    const { id } = insertGroupTx(c, g.reason, decisionId, batch, by, at);
    for (const rid of ids) addItemTx(c, id, rid, g.reason, by, at);
    made.push(id);
  }
  return made.map((id) => groupTx(c, id) as RequestGroup);
}

/** Make the groups of a decision, as person `by` who owns or administers the project. */
export function createGroups(
  db: ProjectDb,
  batch: string | null,
  decision: NewGroup[],
  by: string,
): RequestGroup[] {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      return createGroupsTx(tx, batch, decision, by, now(db));
    }),
  );
}

/** Approve proposed group `key` (at `ifRev` when given), as a person who owns or administers the project. */
export function approveGroup(
  db: ProjectDb,
  key: string,
  ifRev: number | null,
  by: string,
): RequestGroup {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const g = groupTx(tx, key);
      if (g === null) throw rule(`There is no group ${key}.`);
      if (ifRev !== null) atRev(g.rev, ifRev);
      if (g.state !== "proposed")
        throw rule(`Group ${g.code} is not waiting for approval (${g.state}).`);
      const at = now(db);
      tx.query(
        "UPDATE request_groups SET state='approved', approved_at=?2, approved_by=?3 WHERE id=?1",
      ).run(g.id, at, by);
      touchTx(tx, g.id, at);
      return groupTx(tx, g.id) as RequestGroup;
    }),
  );
}
