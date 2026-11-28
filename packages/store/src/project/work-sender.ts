/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What every change of the board checks again inside its own transaction
// (hitmeup-store project/work_sender.rs): the server checks the caller
// before it starts the write, and a seat, a membership, a role or the
// group's place can change between that check and the commit.
//
// - Who: a principal that is not removed or paused; in a group other than
//   the built-in one, with a seat that may post, and for an agent or a
//   service an owner who is there with a seat that lets it post; with the
//   functional role its right rests on, when it rests on one.
// - What it may see: in a `from_join` group, the item it changes was made
//   after its seat began (and after its owner's).
// - Where: the board lives only in a group of this project that is shared
//   with no other project. A group that holds work is not shared later
//   either (holdsWorkTx).

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import { isReplicaTx } from "./replica.ts";
import type { By } from "./work.ts";

/** A Ticket that another one waits for. */
export interface Blocker {
  id: string;
  /** `site#1`. */
  name: string;
  state: string;
  created_seq: number;
  /** The seq of its Request's first line: it is seen with its Request. */
  request_seq: number;
  /** The group it is in. */
  chat_id: string;
}

export const rule = (message: string) => new StoreError({ kind: "work_rule", message });
const forbidden = () => new StoreError({ kind: "forbidden" });

type Seat = { role: string; joined_seq: number };

/** The active seat of `principal` in group `chat`: its role and the seq it began at. */
const seatTx = (c: Database, chat: string, principal: string) =>
  c
    .query<Seat, [string, string]>(
      `SELECT role, joined_seq FROM group_members
         WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL`,
    )
    .get(chat, principal);

/** The live principal of the current owner of agent `agent`. */
const ownerTx = (c: Database, agent: string) =>
  c
    .query<{ id: string }, [string]>(
      `SELECT p.id AS id FROM ownership o JOIN principals p ON p.account_id = o.owner_account_id
         WHERE o.agent_id=?1 AND o.until IS NULL AND p.removed_at IS NULL`,
    )
    .get(agent)?.id ?? null;

/**
 * `by` may change, NOW, the board item made at seq `made` (null: a new one)
 * in the group `chatId` of project `projectId`. `forbidden` for who may
 * not; `work_rule` for a group the board cannot live in.
 */
export function senderTx(
  c: Database,
  projectId: string,
  chatId: string,
  by: By,
  made: number | null,
): void {
  const me = c
    .query<{ kind: string; audit: number }, [string]>(
      "SELECT kind, audit FROM principals WHERE id=?1 AND removed_at IS NULL AND paused_at IS NULL",
    )
    .get(by.actor);
  if (me === null) throw forbidden();
  if (by.role !== null) {
    const has = c
      .query("SELECT 1 FROM functional_roles WHERE principal_id=?1 AND role=?2")
      .get(by.actor, by.role);
    if (has === null) throw forbidden();
  }
  if (chatId === projectId) return;
  const seat = seatTx(c, chatId, by.actor);
  if (seat === null || (seat.role !== "admin" && seat.role !== "member")) throw forbidden();
  // An agent or a service acts within what its owner may do here.
  let floor = me.audit !== 0 ? 0 : seat.joined_seq;
  if (me.kind !== "human") {
    const owner = ownerTx(c, by.actor);
    const ownerSeat = owner === null ? null : seatTx(c, chatId, owner);
    if (ownerSeat === null || !["admin", "member", "sponsor"].includes(ownerSeat.role))
      throw forbidden();
    floor = Math.max(floor, ownerSeat.joined_seq);
  }
  const fromJoin =
    c.query("SELECT 1 FROM groups WHERE id=?1 AND history='from_join'").get(chatId) !== null;
  if (fromJoin && made !== null && made <= floor) throw forbidden();
  if (!localGroup(c, chatId)) {
    throw rule(
      "The board lives only in a group that is not shared with another project: its lines would go over the link. Use a group of this project only.",
    );
  }
}

/** Whether `chatId` is a group of this project alone (not shared, not a replica). */
export function localGroup(c: Database, chatId: string): boolean {
  return (
    c.query("SELECT 1 FROM shared_groups WHERE group_id=?1").get(chatId) === null &&
    !isReplicaTx(c, chatId)
  );
}

/** The name of one of the groups in `share` (`[{"id", "name"}]` JSON) that holds board work, if any: such a group is not shared. */
export function holdsWorkTx(c: Database, share: string): string | null {
  return (
    c
      .query<{ name: string }, [string]>(
        `SELECT g.name AS name FROM json_each(?1) j JOIN groups g ON g.id = json_extract(j.value, '$.id')
         WHERE EXISTS(SELECT 1 FROM work_requests w WHERE w.chat_id = g.id)
            OR EXISTS(SELECT 1 FROM worker_teams wt WHERE wt.group_id = g.id) LIMIT 1`,
      )
      .get(share)?.name ?? null
  );
}

/** The Tickets that Ticket `id` waits for, in order. */
export function blockersTx(c: Database, id: string): Blocker[] {
  return c
    .query<Blocker, [string]>(
      `SELECT t.id AS id, r.code || '#' || t.n AS name, t.state AS state, t.created_seq AS created_seq,
              r.created_seq AS request_seq, r.chat_id AS chat_id
         FROM work_blocks b
         JOIN work_tickets t ON t.id=b.blocked_by JOIN work_requests r ON r.id=t.request_id
         WHERE b.ticket_id=?1 ORDER BY r.code, t.n`,
    )
    .all(id);
}
