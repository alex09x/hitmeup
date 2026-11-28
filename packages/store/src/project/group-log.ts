/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The event log of a SHARED group: what linked projects replicate, at the
// owner (hitmeup-store project/group_log.rs).
//
// - A group is shared once a link shares it (shareGroupsTx); its log starts
//   then, at gseq 1, epoch 1.
// - Every replicated mutation gets the next gseq of its group IN THE SAME
//   TRANSACTION as the mutation (event() calls onEvent): a message created
//   (the complete frozen message), edited (no re-wake), deleted or expired;
//   and the group's directory when it changed (group-directory.ts). No gaps:
//   gseq comes from the group's counter row.
// - An entry keeps `original_digest` = SHA-256 of its canonical body, set
//   once. Erasing a payload keeps every entry that carried it as a REDACTED
//   header: body NULL, digest unchanged, `redacted_by_gseq`.
// - Each entry is queued in `fed_outbox` for every active link sharing the
//   group, in the same transaction.
//
// The paged export (group_page) comes with expiry and edits.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { ulid } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import { onDmEvent } from "./fed-dm.ts";
import { syncTx } from "./group-directory.ts";
import type { ProjectDb } from "./index.ts";

/** One entry of a shared group's log. */
export interface GroupEvent {
  group_id: string;
  gseq: number;
  epoch: number;
  event_id: string;
  /** `message.created`, `message.edited`, `message.deleted`, or `directory.changed`. */
  kind: string;
  message_id: string | null;
  /** For a deletion: the gseq of the message's creation (if logged). */
  creation_gseq: number | null;
  /** The canonical body; null once redacted. */
  body: string | null;
  /** SHA-256 (hex) of the original body; never changes. */
  original_digest: string;
  redacted_by_gseq: number | null;
  redaction_reason: string | null;
  at: number;
  /** The message's canonical sender (`{"project_id", "principal_id"}` JSON). */
  sender: string | null;
  message_created_at: number | null;
  /** The op id of the proposal the message came from, kept in a header too. */
  proposal: string | null;
}

const COLS = `group_id, gseq, epoch, event_id, kind, message_id, creation_gseq, body,
                    original_digest, redacted_by_gseq, redaction_reason, at, sender, message_created_at, proposal`;

/** Who deletes expired messages (`deleted_by`; retention.rs). */
export const BY_RETENTION = "retention";

/** SQL: the canonical identity of principal alias `a`. */
export function canon(a: string): string {
  return `json_object('project_id', CASE ${a}.kind WHEN 'remote' THEN ${a}.remote_project_id
           ELSE (SELECT value FROM meta WHERE key='project_id') END,
         'principal_id', CASE ${a}.kind WHEN 'remote' THEN ${a}.remote_principal_id ELSE ${a}.id END)`;
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function eventsTx(c: Database, gid: string, after: number, limit: number): GroupEvent[] {
  return c
    .query<GroupEvent, [string, number, number]>(
      `SELECT ${COLS} FROM group_events WHERE group_id=?1 AND gseq > ?2 ORDER BY gseq LIMIT ?3`,
    )
    .all(gid, after, Math.max(limit, 1));
}

/**
 * The name of one of the groups in `share` (`[{"id", "name"}]` JSON) that
 * holds board work, if any: such a group is not shared (work_sender.rs).
 */
function holdsWorkTx(c: Database, share: string): string | null {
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

/**
 * Mark the groups a link shares (`share`: `[{"id", "name"}]` JSON) as
 * shared, inside the caller's transaction. Already shared ones keep their
 * log. A group that holds board work is refused: its lines would go over
 * the link.
 */
export function shareGroupsTx(c: Database, share: string, now: number): void {
  const name = holdsWorkTx(c, share);
  if (name !== null) {
    throw new StoreError({
      kind: "work_rule",
      message: `Group #${name} holds board work (Requests and Tickets); such a group is not shared with another project. Share another group.`,
    });
  }
  c.query(
    `INSERT OR IGNORE INTO shared_groups(group_id, shared_at)
         SELECT json_extract(value, '$.id'), ?2 FROM json_each(?1)
         WHERE json_extract(value, '$.id') IN (SELECT id FROM groups)`,
  ).run(share, now);
}

/** Append one entry for shared group `gid` and queue it for its links; its gseq. */
export function appendGroupEvent(
  c: Database,
  gid: string,
  kind: string,
  messageId: string | null,
  creationGseq: number | null,
  body: string,
  at: number,
): number {
  const head = c
    .query<{ head: number; epoch: number }, [string]>(
      "UPDATE shared_groups SET head = head + 1 WHERE group_id=?1 RETURNING head, epoch",
    )
    .get(gid);
  if (head === null) throw new StoreError({ kind: "not_found" });
  // The message's sender and creation time, from its row (kept after a
  // deletion), stored with the entry: a header keeps naming them.
  c.query(
    `INSERT INTO group_events(${COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,NULL,NULL,?10,
               (SELECT ${canon("p")} FROM messages m JOIN principals p ON p.id = m.sender_id WHERE m.id=?6),
               (SELECT created_at FROM messages WHERE id=?6),
               (SELECT proposal_op FROM messages WHERE id=?6))`,
  ).run(gid, head.head, head.epoch, ulid(), kind, messageId, creationGseq, body, sha256(body), at);
  c.query(
    `INSERT INTO fed_outbox(link_id, group_id, gseq, created_at)
         SELECT l.id, ?1, ?2, ?3 FROM links l
         WHERE l.state='active' AND EXISTS (
           SELECT 1 FROM json_each(l.share_out) WHERE json_extract(value, '$.id') = ?1)`,
  ).run(gid, head.head, at);
  return head.head;
}

/** The one text a query gives; no row is an error, as Rust's query_row. */
function text(c: Database, sql: string, ...args: (string | null)[]): string {
  const row = c.query<{ t: string }, (string | null)[]>(sql).get(...args);
  if (row === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  return row.t;
}

/** The canonical body of message `id`'s creation: the COMPLETE frozen message. */
function createdBody(c: Database, id: string): string {
  const [sender, reached, target] = [canon("p"), canon("tp"), canon("rp")];
  return text(
    c,
    `SELECT json_object('kind', 'message.created', 'message', json_object(
                    'id', m.id, 'thread_id', m.thread_id, 'reply_to', m.reply_to,
                    'sender', ${sender}, 'sender_kind', p.kind, 'kind', m.kind,
                    'body', m.body, 'priority', m.priority, 'hops', m.hops,
                    'selectors', json(m.selectors), 'refs', json(m.refs),
                    'created_at', m.created_at, 'expires_at', m.expires_at, 'proposal', m.proposal_op),
                  'mentions', json((SELECT json_group_array(json_object('kind', x.kind, 'target', x.target,
                      'principals', json((SELECT json_group_array(json(${reached})) FROM (SELECT tp.*
                         FROM mention_targets t JOIN principals tp ON tp.id = t.principal_id
                         WHERE t.message_id=x.message_id AND t.kind=x.kind AND t.target=x.target
                         ORDER BY t.principal_id) tp))))
                     FROM (SELECT * FROM mentions WHERE message_id=m.id ORDER BY kind, target) x)),
                  'files', json((SELECT json_group_array(json_object('idx', a.idx, 'name', a.name,
                      'sha256', a.sha256, 'size', a.size, 'mime', a.mime))
                     FROM (SELECT * FROM attachments WHERE message_id=m.id ORDER BY idx) a)),
                  'targets', json((SELECT json_group_array(json_object('principal', json(${target}),
                      'attention', rp.attention, 'reason', rp.reason))
                     FROM (SELECT x.attention, x.reason, q.* FROM (
                             SELECT recipient_id AS pid, attention, reason FROM deliveries
                               WHERE message_id=m.id AND retired_at IS NULL
                             UNION ALL
                             SELECT principal_id, attention, reason FROM message_remote_targets
                               WHERE message_id=m.id) x
                           JOIN principals q ON q.id = x.pid
                           ORDER BY x.pid) rp))) AS t
                 FROM messages m JOIN principals p ON p.id = m.sender_id WHERE m.id=?1`,
    id,
  );
}

/**
 * Called by the project event log for every event, inside its transaction:
 * replicated mutations of a shared group get their entry.
 */
export function onEvent(
  c: Database,
  audience: string,
  kind: string,
  objectId: string,
  at: number,
): void {
  // A DM across a link: its authority queues the change for the peer.
  if (audience.startsWith("dm:")) {
    onDmEvent(c, audience.slice("dm:".length), kind, objectId, at);
    return;
  }
  if (!audience.startsWith("group:")) return;
  const gid = audience.slice("group:".length);
  if (c.query("SELECT 1 FROM shared_groups WHERE group_id=?1").get(gid) === null) return;
  const creation = () =>
    c
      .query<{ gseq: number }, [string, string]>(
        `SELECT gseq FROM group_events
             WHERE group_id=?1 AND message_id=?2 AND kind='message.created'`,
      )
      .get(gid, objectId)?.gseq ?? null;
  if (kind === "message.created") {
    // The directory its targets were resolved against comes first.
    syncTx(c, gid, at);
    const gseq = appendGroupEvent(c, gid, kind, objectId, null, createdBody(c, objectId), at);
    c.query("UPDATE messages SET creation_gseq=?2 WHERE id=?1").run(objectId, gseq);
  } else if (kind === "message.edited") {
    // A new version, ordered after its creation; no re-wake.
    const body = text(
      c,
      `SELECT json_object('kind', 'message.edited', 'message_id', m.id,
                    'revision', (SELECT MAX(revision) FROM message_revisions WHERE message_id=m.id),
                    'body', m.body, 'edited_at', m.edited_at) AS t
                 FROM messages m WHERE m.id=?1`,
      objectId,
    );
    appendGroupEvent(c, gid, kind, objectId, creation(), body, at);
  } else if (kind === "message.deleted") {
    const reason =
      c
        .query<{ r: string }, [string, string]>(
          "SELECT CASE WHEN deleted_by=?2 THEN 'expired' ELSE 'deleted' END AS r FROM messages WHERE id=?1",
        )
        .get(objectId, BY_RETENTION)?.r ?? "deleted";
    const body = text(
      c,
      "SELECT json_object('kind', 'message.deleted', 'message_id', ?1, 'reason', ?2) AS t",
      objectId,
      reason,
    );
    const gseq = appendGroupEvent(c, gid, kind, objectId, creation(), body, at);
    // Every version that carries the payload (the creation and each edit)
    // stays as a header: no payload, the same digest.
    c.query(
      `UPDATE group_events SET body=NULL, redacted_by_gseq=?3, redaction_reason=?4
                 WHERE group_id=?1 AND message_id=?2 AND kind IN ('message.created','message.edited')`,
    ).run(gid, objectId, gseq, reason);
  }
}

/** A shared group's epoch and head gseq, or null if it isn't shared. */
export function sharedGroup(db: ProjectDb, gid: string): { epoch: number; head: number } | null {
  return read(db, (c) =>
    c
      .query<{ epoch: number; head: number }, [string]>(
        "SELECT epoch, head FROM shared_groups WHERE group_id=?1",
      )
      .get(gid),
  );
}

/** Entries of group `gid` after `after`, in gseq order, at most `limit`. */
export function groupEvents(
  db: ProjectDb,
  gid: string,
  after: number,
  limit: number,
): GroupEvent[] {
  return read(db, (c) => eventsTx(c, gid, after, limit));
}

/** Outbox entries not sent yet, oldest first. */
export function fedOutboxPending(
  db: ProjectDb,
  limit: number,
): { link_id: string; group_id: string; gseq: number }[] {
  return read(db, (c) =>
    c
      .query<{ link_id: string; group_id: string; gseq: number }, [number]>(
        "SELECT link_id, group_id, gseq FROM fed_outbox WHERE sent_at IS NULL ORDER BY id LIMIT ?1",
      )
      .all(Math.max(limit, 1)),
  );
}
