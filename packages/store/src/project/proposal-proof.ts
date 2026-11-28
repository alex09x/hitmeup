/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// When a copy from another project's log may name a member of THIS project
// as its sender (hitmeup-store project/proposal_proof.rs): only for that
// member's own proposal, and only for what it proposed. An owner that
// accepted "safe" can't hand back "evil" (or another kind, priority, parent
// or position) under the accepted id: the copy must say the proposal's
// `intent` and, in a group, sit at the accepted gseq. A full copy whose
// proposal's intent can't be known is refused (fail closed). A creation the
// owner already redacted shows nothing, so the accepted id and position
// suffice.
//
// The owner's entry names the proposal's op id. A proposal whose answer
// never came (queued, or `unknown` after its link went away) that went out
// is reconciled by EXACTLY that op id: never by another proposal that
// happens to say the same, and never one that was not sent (an op id is a
// receipt, not a credential).

import type { Database } from "bun:sqlite";

/** Where a copy lives: a replica group, or a DM thread kept by the other project. */
export type ProofChat = "group" | "dm";

/** The proposals of chat `chat` (`group`: replica group `?1`; `dm`: local DM thread `?1`). */
function scope(chat: ProofChat): string {
  return chat === "group"
    ? `JOIN replica_groups s ON s.owner_project_id = p.owner_project_id AND s.group_id = p.group_id
           AND s.local_group_id = ?1`
    : `JOIN fed_dms s ON s.authority_project_id = p.owner_project_id AND s.authority_thread_id = p.group_id
           AND s.thread_id = ?1`;
}

/**
 * Whether a copy saying `said` (null: redacted, nothing shown) matches a
 * proposal that kept intent `kept` (null: unknown): a full copy needs a
 * known, equal intent.
 */
const contentOk = (said: string | null, kept: string | null) =>
  said === null || (kept !== null && said === kept);

/** What a creation shows of itself: the intent of what it says (null: redacted), and the proposal it names. */
export interface Shown {
  intent: string | null;
  op: string | null;
}

/**
 * Whether local member `sender` authored the creation of message `id` in
 * `local` (as `chat` says), logged at owner position `gseq` (0 in a DM),
 * showing `shown`. An unsettled proposal with exactly that op id is settled
 * as accepted here, at `now`.
 */
export function authoredTx(
  c: Database,
  chat: ProofChat,
  local: string,
  id: string,
  gseq: number,
  sender: string,
  shown: Shown,
  now: number,
): boolean {
  const where = scope(chat);
  const accepted = c
    .query<
      { op_id: string; intent: string | null; owner_gseq: number | null },
      [string, string, string, string]
    >(
      `SELECT p.op_id AS op_id, p.intent AS intent, p.owner_gseq AS owner_gseq FROM fed_proposals p ${where}
                 WHERE p.message_id=?2 AND p.sender_id=?3 AND p.status='accepted' AND p.chat=?4`,
    )
    .get(local, id, sender, chat);
  if (accepted !== null) {
    const position = chat === "dm" || accepted.owner_gseq === gseq;
    const sameOp = shown.op === null || shown.op === accepted.op_id;
    return position && sameOp && contentOk(shown.intent, accepted.intent);
  }
  if (shown.op === null) return false;
  const unsettled = c
    .query<{ intent: string | null }, [string, string, string, string]>(
      `SELECT p.intent AS intent FROM fed_proposals p ${where}
                 WHERE p.op_id=?2 AND p.sender_id=?3 AND p.chat=?4 AND p.status IN ('queued','unknown')
                   AND p.sent_at IS NOT NULL
                   AND p.message_id IS NULL`,
    )
    .get(local, shown.op, sender, chat);
  if (unsettled === null || !contentOk(shown.intent, unsettled.intent)) return false;
  c.query(
    `UPDATE fed_proposals SET status='accepted', message_id=?2, owner_gseq=?3, reason=NULL, last_error=NULL,
           updated_at=?4 WHERE op_id=?1`,
  ).run(shown.op, id, gseq, now);
  return true;
}

/** The owner erased message `id`: the text of the proposal that made it goes too (its intent stays). */
export function redactTx(c: Database, id: string): void {
  c.query(
    "UPDATE fed_proposals SET request = json_remove(request, '$.body') WHERE message_id=?1 AND json_valid(request)",
  ).run(id);
}
