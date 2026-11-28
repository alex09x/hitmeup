/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The local copies of one replica's messages (hitmeup-store
// project/replica_copy.rs; replica-apply.ts calls these inside its
// transaction). Every mutation is bound to THIS replica: a copy lives in the
// replica's local group, and an entry naming a message id that exists
// anywhere else here is refused. A sender of our own project is refused too,
// unless it proposed exactly that (proposal-proof.ts).

import type { Database } from "bun:sqlite";
import { isKind, StoreError } from "../error.ts";
import { deleteCopyTx } from "./edits.ts";
import { event } from "./events.ts";
import { remoteTx } from "./fed-dm.ts";
import { BY_RETENTION } from "./group-log.ts";
import { holdFullWakesTx, type ImportLimits } from "./held-wakes.ts";
import { authoredTx, redactTx, type Shown } from "./proposal-proof.ts";
import { intentAt } from "./proposals.ts";

export const invalid = (why: string) => new StoreError({ kind: "invalid", message: why });

/** Whether message `id` is a copy in replica group `local`: true if so, false if it doesn't exist here; any other place is refused. */
function ours(tx: Database, id: string, local: string): boolean {
  const chat = tx
    .query<{ chat_kind: string; chat_id: string }, [string]>(
      "SELECT chat_kind, chat_id FROM messages WHERE id=?1",
    )
    .get(id);
  if (chat === null) return false;
  if (chat.chat_kind === "group" && chat.chat_id === local) return true;
  throw invalid(`message ${id} is not this replica's`);
}

/** Where a copy is made: this project and the replica's local group. */
export interface Here {
  me: string;
  local: string;
}

/**
 * The local principal for canonical (`project`, `id`), the sender of message
 * `msg` in replica `here.local`: a remote one by identity (made if new); one
 * of this project only if it proposed exactly that, at that position (else
 * unproven: refused).
 */
function senderOf(
  tx: Database,
  here: Here,
  msg: string,
  [project, id]: readonly [string, string],
  gseq: number,
  shown: Shown,
  now: number,
): string {
  if (
    project === here.me &&
    id !== "" &&
    authoredTx(tx, "group", here.local, msg, gseq, id, shown, now)
  )
    return id;
  if (project === here.me || project === "" || id === "") {
    throw invalid(`an owner's entry names a sender of this project (${id}) or none`);
  }
  return remoteTx(tx, project, id, now);
}

/**
 * Whether the copy's sender (`?6`) may wake member `gm.principal_id` under
 * its sender policy (messaging may_wake, in SQL): no policy, or a rule a
 * LOCAL sender matches (`project`, `owner`, `@name`, `#group` with its
 * effective seat there). A remote sender matches none.
 */
const WAKE_OK = `(NOT EXISTS (SELECT 1 FROM sender_policies sp WHERE sp.agent_id = gm.principal_id)
  OR EXISTS (SELECT 1 FROM sender_policies sp JOIN principals s ON s.id = ?6 AND s.kind <> 'remote'
    WHERE sp.agent_id = gm.principal_id AND (
      sp.rule = 'project'
      OR (sp.rule = 'owner' AND EXISTS (SELECT 1 FROM ownership o WHERE o.agent_id = gm.principal_id
            AND o.until IS NULL AND o.owner_account_id = s.account_id))
      OR (substr(sp.rule, 1, 1) = '@' AND lower(substr(sp.rule, 2)) = lower(s.name))
      OR (substr(sp.rule, 1, 1) = '#' AND EXISTS (SELECT 1 FROM groups g2 JOIN group_members m2 ON m2.group_id = g2.id
            WHERE lower(g2.name) = lower(substr(sp.rule, 2)) AND m2.principal_id = s.id AND m2.left_at IS NULL
              AND m2.role <> 'sponsor'
              AND (s.kind = 'human' OR EXISTS (SELECT 1 FROM ownership o2
                JOIN principals op2 ON op2.account_id = o2.owner_account_id AND op2.removed_at IS NULL
                JOIN group_members om ON om.principal_id = op2.id AND om.group_id = g2.id AND om.left_at IS NULL
                WHERE o2.agent_id = s.id AND o2.until IS NULL)))))))`;

const jsonAt = (tx: Database, body: string, path: string) =>
  tx
    .query<{ v: string | number | null }, [string, string]>("SELECT json_extract(?1, ?2) AS v")
    .get(body, path)?.v ?? null;
const textAt = (tx: Database, body: string, path: string) => {
  const v = jsonAt(tx, body, path);
  return v === null ? null : String(v);
};

/** An integer the body must have (as rusqlite's i64 read: anything else is a database error). */
function intAt(tx: Database, body: string, path: string): number {
  const v = jsonAt(tx, body, path);
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new StoreError({ kind: "sqlite", message: `Invalid column type at ${path}` });
  }
  return v;
}

/**
 * A creation's copy, logged at `gseq`. `id` is the entry's message id (the
 * body must say the same); `named` is the proposal op the owner names beside
 * the body (a legacy body lacks it), which must agree with one the body
 * names. Woken members' inboxes obey `limits`.
 */
export function createCopy(
  tx: Database,
  here: Here,
  id: string,
  gseq: number,
  named: string | null,
  body: string,
  now: number,
  limits: ImportLimits,
): void {
  if (textAt(tx, body, "$.message.id") !== id || textAt(tx, body, "$.kind") !== "message.created") {
    throw invalid(`the entry and its body disagree about ${id}`);
  }
  if (ours(tx, id, here.local)) return; // already copied (the same position seen again)
  const sp = textAt(tx, body, "$.message.sender.project_id") ?? "";
  const si = textAt(tx, body, "$.message.sender.principal_id") ?? "";
  const intent = intentAt(tx, body, "$.message");
  const said = textAt(tx, body, "$.message.proposal");
  if (said !== null && named !== null && said !== named) {
    throw invalid(`the entry for ${id} names another proposal than its body`);
  }
  const op = said ?? named;
  const sender = senderOf(tx, here, id, [sp, si], gseq, { intent, op }, now);
  const at = intAt(tx, body, "$.message.created_at");
  const seq = event(tx, "message.created", id, `group:${here.local}`, `{"message_id":"${id}"}`, at);
  tx.query(
    `INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, reply_to, sender_id, kind, body,
           selectors, refs, hops, priority, created_at, expires_at, remote_files)
         SELECT ?2, ?3, 'group', ?4, json_extract(?1, '$.message.thread_id'),
           json_extract(?1, '$.message.reply_to'), ?5, json_extract(?1, '$.message.kind'),
           json_extract(?1, '$.message.body'), COALESCE(json(json_extract(?1, '$.message.selectors')), '{}'),
           json_extract(?1, '$.message.refs'), json_extract(?1, '$.message.hops'),
           json_extract(?1, '$.message.priority'), json_extract(?1, '$.message.created_at'),
           json_extract(?1, '$.message.expires_at'),
           CASE WHEN json_array_length(?1, '$.files') > 0 THEN json(json_extract(?1, '$.files')) END`,
  ).run(body, id, seq, here.local, sender);
  tx.query(
    `INSERT INTO message_revisions(message_id, revision, body, created_at)
         SELECT id, 0, body, created_at FROM messages WHERE id=?1`,
  ).run(id);
  // Our members as this project sees them (no delivery to a sponsor seat; an
  // agent or service only while its owner holds a seat here): passive, or a
  // wake where the owner's frozen targets name them and the agent's own
  // sender policy allows it.
  tx.query(
    `INSERT INTO deliveries(message_id, recipient_id, attention, reason, state, updated_at)
         SELECT ?2, gm.principal_id,
           CASE WHEN t.attention = 'wake' AND ${WAKE_OK} THEN 'wake' ELSE 'passive' END,
           CASE WHEN t.attention = 'wake' AND ${WAKE_OK} THEN t.reason END,
           'pending', ?5
         FROM group_members gm JOIN principals p ON p.id = gm.principal_id
         JOIN groups g ON g.id = gm.group_id
         LEFT JOIN (SELECT json_extract(value, '$.principal.principal_id') AS pid,
                           json_extract(value, '$.attention') AS attention,
                           json_extract(value, '$.reason') AS reason
                    FROM json_each(?1, '$.targets')
                    WHERE json_extract(value, '$.principal.project_id') = ?4) t ON t.pid = gm.principal_id
         WHERE gm.group_id=?3 AND gm.left_at IS NULL AND gm.role <> 'sponsor'
           AND p.removed_at IS NULL AND gm.principal_id <> ?6
           AND (g.history <> 'from_join' OR ?7 > gm.joined_seq)
           AND (p.kind = 'human' OR EXISTS (
             SELECT 1 FROM ownership o
               JOIN principals op ON op.account_id = o.owner_account_id AND op.removed_at IS NULL
               JOIN group_members ogm ON ogm.principal_id = op.id AND ogm.group_id = gm.group_id
                    AND ogm.left_at IS NULL
                    AND (g.history <> 'from_join' OR ?7 > ogm.joined_seq)
             WHERE o.agent_id = gm.principal_id AND o.until IS NULL))`,
  ).run(body, id, here.local, here.me, now, sender, seq);
  // Each woken member's inbox, as for this project's own sends: a wake that
  // doesn't fit is HELD, and comes when room frees, in order.
  const urgent = textAt(tx, body, "$.message.priority") === "urgent";
  holdFullWakesTx(tx, id, urgent, limits, now);
}

/** A redacted creation's header: its sender, time and why. */
export interface Redacted {
  sender: readonly [project: string, id: string];
  created_at: number;
  reason: string | null;
}

/**
 * A redacted creation never seen here, logged at `gseq`: a tombstone copy at
 * its place (no payload, no deliveries). The header names the proposal it
 * came from (`op`): our own unsettled proposal is settled by it, and its
 * text erased too.
 */
export function tombstoneCopy(
  tx: Database,
  here: Here,
  id: string,
  gseq: number,
  op: string | null,
  h: Redacted,
  now: number,
): void {
  if (ours(tx, id, here.local)) return;
  let sender: string;
  try {
    sender = senderOf(tx, here, id, h.sender, gseq, { intent: null, op }, now);
  } catch (e) {
    // An erased creation naming our member that nothing proves (an entry from
    // before entries named their proposal): it shows nothing, so the log
    // goes on, under a placeholder of the owner's project, never as our
    // member's.
    if (!(isKind(e, "invalid") && h.sender[0] === here.me && op === null)) throw e;
    sender = unprovenTx(tx, here.local, now);
  }
  redactTx(tx, id);
  const by = h.reason === "expired" ? BY_RETENTION : "owner";
  const seq = event(
    tx,
    "message.deleted",
    id,
    `group:${here.local}`,
    `{"message_id":"${id}"}`,
    now,
  );
  tx.query(
    `INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, sender_id, kind, body, selectors,
           hops, priority, created_at, deleted_at, deleted_by)
         VALUES (?1, ?2, 'group', ?3, ?1, ?4, 'text', NULL, '{}', 0, 'normal', ?5, ?6, ?7)`,
  ).run(id, seq, here.local, sender, h.created_at, now, by);
  tx.query("INSERT INTO tombstones(message_id, deleted_by, deleted_at) VALUES (?1, ?2, ?3)").run(
    id,
    by,
    now,
  );
}

/** The placeholder sender of the owner of replica `local` for an erased creation whose sender can't be proven. */
function unprovenTx(tx: Database, local: string, now: number): string {
  const owner = tx
    .query<{ o: string }, [string]>(
      "SELECT owner_project_id AS o FROM replica_groups WHERE local_group_id=?1",
    )
    .get(local);
  if (owner === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  return remoteTx(tx, owner.o, "unproven", now);
}

/** The body of an edit or deletion entry names that very message and that very kind; refused otherwise. */
function agrees(tx: Database, body: string, kind: string, id: string): void {
  if (textAt(tx, body, "$.message_id") !== id || textAt(tx, body, "$.kind") !== kind) {
    throw invalid(`the ${kind} entry and its body disagree about ${id}`);
  }
}

/** An edit of a copy: a new revision and a local `message.edited` event. */
export function editCopy(tx: Database, local: string, id: string, body: string): void {
  agrees(tx, body, "message.edited", id);
  if (!ours(tx, id, local)) return; // created before we followed: nothing to edit
  // Our member's own post: the owner can't change what it said.
  const localAuthor = tx
    .query(
      `SELECT 1 FROM messages m JOIN principals p ON p.id = m.sender_id
           WHERE m.id=?1 AND p.kind <> 'remote'`,
    )
    .get(id);
  if (localAuthor !== null) return;
  const { changes } = tx
    .query(
      `UPDATE messages SET body=json_extract(?1, '$.body'), edited_at=json_extract(?1, '$.edited_at')
         WHERE id=?2 AND chat_id=?3 AND deleted_at IS NULL`,
    )
    .run(body, id, local);
  if (changes === 0) return;
  tx.query(
    `INSERT OR IGNORE INTO message_revisions(message_id, revision, body, created_at)
             VALUES (?2, json_extract(?1, '$.revision'), json_extract(?1, '$.body'), json_extract(?1, '$.edited_at'))`,
  ).run(body, id);
  const rev = intAt(tx, body, "$.revision");
  const at = intAt(tx, body, "$.edited_at");
  event(tx, "message.edited", id, `group:${local}`, `{"message_id":"${id}","revision":${rev}}`, at);
}

/** A deletion or expiry of a copy. */
export function deleteCopy(
  tx: Database,
  local: string,
  id: string,
  body: string,
  now: number,
): void {
  agrees(tx, body, "message.deleted", id);
  if (!ours(tx, id, local)) return;
  const by = textAt(tx, body, "$.reason") === "expired" ? BY_RETENTION : "owner";
  deleteCopyTx(tx, id, by, now);
}
