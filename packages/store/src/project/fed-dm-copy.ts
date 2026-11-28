/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A cross-project DM's copies at the peer (hitmeup-store
// project/fed_dm_copy.rs): the authority pushes each creation and deletion;
// here a copy goes into this side's thread only. Its sender is the other
// member (the authority's), or our own member only for the message our
// member's accepted submission became. Our member is woken (within its
// inbox: a wake that doesn't fit is held); a deletion erases the copy.

import type { Database } from "bun:sqlite";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { deleteCopyTx } from "./edits.ts";
import { event } from "./events.ts";
import { type FedDm, fedDmOf, remoteTx } from "./fed-dm.ts";
import { holdFullWakesTx, type ImportLimits } from "./held-wakes.ts";
import type { ProjectDb } from "./index.ts";
import { intAt, textAt } from "./json-at.ts";
import { authoredTx, redactTx } from "./proposal-proof.ts";
import { intentAt } from "./proposals.ts";
import { invalid } from "./replica-copy.ts";

const me = (c: Database) =>
  c.query<{ v: string }, []>("SELECT value AS v FROM meta WHERE key='project_id'").get()?.v ?? "";

/**
 * The local sender of a copy of message `msg` saying `intent` (from
 * submission `op`, if named) that names canonical (`project`, `id`): our
 * member only for its own submission of exactly that.
 */
function senderOf(
  c: Database,
  dm: FedDm,
  [project, id]: readonly [string, string],
  msg: string,
  intent: string,
  op: string | null,
  now: number,
): string {
  const here = me(c);
  if (
    project === here &&
    id === dm.local_member &&
    authoredTx(c, "dm", dm.thread_id, msg, 0, id, { intent, op }, now)
  ) {
    return id;
  }
  if (project === dm.authority_project_id && project !== here) {
    const p = remoteTx(c, project, id, now);
    if (p === dm.remote_member) return p;
  }
  throw invalid(`a DM copy names a sender that isn't this DM's (${id})`);
}

/**
 * Whether the local member may be woken by this DM copy from the other
 * project: a person, or an agent with no sender policy (a remote sender
 * matches no local rule) whose owner is still an active member here.
 * Otherwise the copy is passive: no new work.
 */
const WAKE_OK = `EXISTS (SELECT 1 FROM principals r WHERE r.id = ?2 AND r.removed_at IS NULL AND (r.kind = 'human' OR (
    ?4 AND NOT EXISTS (SELECT 1 FROM sender_policies sp WHERE sp.agent_id = r.id)
    AND EXISTS (SELECT 1 FROM ownership o JOIN principals op ON op.account_id = o.owner_account_id
                  AND op.removed_at IS NULL WHERE o.agent_id = r.id AND o.until IS NULL))))`;

/**
 * Refuse a parent or root id that is a message of another chat here; an id
 * this DM doesn't have (yet, or erased) is kept as the authority said.
 */
function ancestorOk(c: Database, thread: string, id: string | null): void {
  if (id === null) return;
  const chat = c
    .query<{ t: string }, [string]>("SELECT chat_id AS t FROM messages WHERE id=?1")
    .get(id);
  if (chat !== null && chat.t !== thread) throw invalid(`message ${id} is not this DM's`);
}

/** Whether a copy may wake our member, and the reason it gives. */
function dmWake(
  c: Database,
  dm: FedDm,
  body: string,
  replyTo: string | null,
): { eligible: boolean; reason: string } {
  const r = c
    .query<{ human: number | null; addressed: number }, [string]>(
      `SELECT CASE CAST(json_extract(?1,'$.message.sender_kind') AS TEXT)
                  WHEN 'human' THEN 1 WHEN 'agent' THEN 0 WHEN 'service' THEN 0 ELSE NULL END AS human,
                coalesce(json_type(?1,'$.message.addressed')='true',0) AS addressed`,
    )
    .get(body);
  const human = r?.human ?? null;
  if (r !== null && r.addressed !== 0) return { eligible: true, reason: "mentioned" };
  if (replyTo !== null && human !== 1) {
    const parent = c
      .query<{ s: string }, [string, string]>(
        "SELECT sender_id AS s FROM messages WHERE id=?1 AND chat_id=?2",
      )
      .get(replyTo, dm.thread_id);
    // A legacy sender has unknown kind. When the parent is missing, require
    // an address too. Neither case can prove an implicit wake.
    return {
      eligible: human !== null && parent !== null && parent.s !== dm.local_member,
      reason: "dm",
    };
  }
  return { eligible: true, reason: "dm" };
}

/**
 * A creation of message `id` we have already (`body`, meaning `intent`): it
 * must say the same (else refused); a copy made before expiries travelled
 * learns its sender's expiry from it, a known one is never moved. Whether
 * the expiry was filled.
 */
function sameCopyTx(c: Database, id: string, body: string, intent: string): boolean {
  const kept = c
    .query<{ k: string }, [string]>(
      `SELECT json_object('kind', kind, 'priority', priority, 'reply_to', reply_to, 'body', body) AS k
             FROM messages WHERE id=?1 AND deleted_at IS NULL`,
    )
    .get(id);
  // Erased here since: nothing to compare.
  if (kept !== null && intentAt(c, kept.k, "$") !== intent)
    throw invalid(`message ${id} says something else now`);
  return (
    c
      .query(
        `UPDATE messages SET expires_at = json_extract(?2, '$.message.expires_at')
         WHERE id=?1 AND expires_at IS NULL AND json_type(?2, '$.message.expires_at') = 'integer'`,
      )
      .run(id, body).changes > 0
  );
}

/** A deletion of `id` (`found`: whether its copy is here). */
function deleted(
  c: Database,
  dm: FedDm,
  id: string,
  body: string,
  found: boolean,
  now: number,
): boolean {
  if (found) return deleteCopyTx(c, id, "owner", now);
  // Never seen here: remembered, so a late creation never shows it.
  c.query(
    "INSERT OR IGNORE INTO fed_dm_erased(thread_id, message_id, erased_at) VALUES (?1,?2,?3)",
  ).run(dm.thread_id, id, now);
  // Our member's submission it came from is settled by it, and its text erased.
  const op = textAt(c, body, "$.proposal");
  if (op !== null) {
    authoredTx(c, "dm", dm.thread_id, id, 0, dm.local_member, { intent: null, op }, now);
    redactTx(c, id);
  }
  return true;
}

/** A creation of `id`, new here. */
function created(
  c: Database,
  dm: FedDm,
  id: string,
  body: string,
  limits: ImportLimits,
  now: number,
): boolean {
  const thread = dm.thread_id;
  const intent = intentAt(c, body, "$.message");
  const sp = textAt(c, body, "$.message.sender.project_id") ?? "";
  const si = textAt(c, body, "$.message.sender.principal_id") ?? "";
  const sender = senderOf(c, dm, [sp, si], id, intent, textAt(c, body, "$.message.proposal"), now);
  const replyTo = textAt(c, body, "$.message.reply_to");
  const root = textAt(c, body, "$.message.thread_id") ?? id;
  ancestorOk(c, thread, replyTo);
  ancestorOk(c, thread, root);
  const at = intAt(c, body, "$.message.created_at");
  const seq = event(c, "message.created", id, `dm:${thread}`, `{"message_id":"${id}"}`, at);
  c.query(
    `INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, reply_to, sender_id, kind, body,
                   selectors, hops, priority, created_at, expires_at)
                 SELECT ?2, ?3, 'dm', ?4, ?5, ?6, ?7, json_extract(?1, '$.message.kind'),
                   json_extract(?1, '$.message.body'), '{}', json_extract(?1, '$.message.hops'),
                   json_extract(?1, '$.message.priority'), json_extract(?1, '$.message.created_at'),
                   json_extract(?1, '$.message.expires_at')`,
  ).run(body, id, seq, thread, root, replyTo, sender);
  c.query(
    `INSERT INTO message_revisions(message_id, revision, body, created_at)
                 SELECT id, 0, body, created_at FROM messages WHERE id=?1`,
  ).run(id);
  if (sender !== dm.local_member) {
    const { eligible, reason } = dmWake(c, dm, body, replyTo);
    c.query(
      `INSERT INTO deliveries(message_id, recipient_id, attention, reason, state, updated_at)
                         SELECT ?1, ?2, CASE WHEN ${WAKE_OK} THEN 'wake' ELSE 'passive' END,
                           CASE WHEN ${WAKE_OK} THEN ?5 END, 'pending', ?3
                         WHERE EXISTS (SELECT 1 FROM principals WHERE id=?2 AND removed_at IS NULL)`,
    ).run(id, dm.local_member, now, eligible ? 1 : 0, reason);
    holdFullWakesTx(c, id, textAt(c, body, "$.message.priority") === "urgent", limits, now);
  }
  return true;
}

/**
 * Apply pushed entry `pos` (`body`: `{kind: created, message}` or `{kind:
 * deleted, message_id}`) to `dm`'s local thread, inside the caller's
 * transaction; whether anything changed. Entries apply in order: one at or
 * before the DM's last applied position is old and changes nothing.
 */
function applyTx(
  c: Database,
  dm: FedDm,
  pos: number,
  body: string,
  limits: ImportLimits,
  now: number,
): boolean {
  const thread = dm.thread_id;
  const applied = c
    .query<{ p: number }, [string]>("SELECT applied_pos AS p FROM fed_dms WHERE thread_id=?1")
    .get(thread);
  if (applied === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  const id = textAt(c, body, "$.message.id") ?? textAt(c, body, "$.message_id");
  if (id === null) throw invalid("a DM entry without its message");
  const kind = textAt(c, body, "$.kind");
  if (pos <= applied.p) {
    // Old (a lost ACK's retry): no effect again, except that a copy from
    // before expiries travelled learns its expiry from the same creation;
    // another content is refused.
    const ours =
      c.query("SELECT 1 FROM messages WHERE id=?1 AND chat_id=?2").get(id, thread) !== null;
    if (kind !== "created" || !ours) return false;
    return sameCopyTx(c, id, body, intentAt(c, body, "$.message"));
  }
  const found = c
    .query<{ t: string }, [string]>("SELECT chat_id AS t FROM messages WHERE id=?1")
    .get(id);
  if (found !== null && found.t !== thread) throw invalid(`message ${id} is not this DM's`);
  c.query("UPDATE fed_dms SET applied_pos=?2 WHERE thread_id=?1").run(thread, pos);
  const erased =
    c.query("SELECT 1 FROM fed_dm_erased WHERE thread_id=?1 AND message_id=?2").get(thread, id) !==
    null;
  if (kind === "deleted") return deleted(c, dm, id, body, found !== null, now);
  if (kind !== "created") throw invalid("a DM entry of an unknown kind");
  const intent = intentAt(c, body, "$.message");
  if (erased) return false;
  if (found !== null) return sameCopyTx(c, id, body, intent);
  return created(c, dm, id, body, limits, now);
}

/**
 * Apply entry `pos` the authority pushed for DM (`authority`,
 * `authorityThread`) over link `linkId` (the DM's, active, DMs allowed);
 * whether anything changed.
 */
export function applyDmCopy(
  db: ProjectDb,
  linkId: string,
  authority: string,
  authorityThread: string,
  pos: number,
  body: string,
  limits: ImportLimits,
  now: number,
): boolean {
  const dm = fedDmOf(db, authority, authorityThread);
  if (dm === null || dm.link_id !== linkId) throw new StoreError({ kind: "not_found" });
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (
        tx
          .query("SELECT 1 FROM links WHERE id=?1 AND state='active' AND allow_dm=1")
          .get(linkId) === null
      ) {
        throw new StoreError({ kind: "forbidden" });
      }
      return applyTx(tx, dm, pos, body, limits, now);
    }),
  );
}
