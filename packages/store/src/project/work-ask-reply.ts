/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A reply of the asking project to the planner's questions (no Rust
// reference): when a message of the peer arrives in the ask thread of a
// Request whose planner waits for it (shape status 'asking'), the Request
// goes back to shaping with the reply, and the planner gets the reply and
// the whole thread on its next Run.

import type { Database } from "bun:sqlite";
import { changedTx, logTx, requestTx } from "./work.ts";
import type { AskOrigin } from "./work-ask.ts";

/** The first 500 characters of `text`, as the note of a journal entry. */
const cut = (text: string): string => [...text.trim()].slice(0, 500).join("");

/**
 * Message `text` of the peer arrived in the thread of the ask Request `o` came
 * in by. When the planner waits for it (or has already a reply to shape with),
 * the reply is kept and the Request is ready to be shaped again. Whether it was.
 */
export function replyToPlannerTx(tx: Database, o: AskOrigin, text: string, now: number): boolean {
  const r = requestTx(tx, o.request_id);
  if (r === null || r.state !== "shaping" || r.cancel_pending) return false;
  const s = tx
    .query<{ status: string; reply: string | null }, [string]>(
      "SELECT status, reply FROM work_shapes WHERE request_id=?1",
    )
    .get(r.id);
  if (s === null || !(s.status === "asking" || (s.status === "ready" && s.reply !== null)))
    return false;
  const reply = s.reply === null ? text : `${s.reply}\n\n${text}`;
  tx.query("UPDATE work_shapes SET status='ready',reply=?2,failed=0 WHERE request_id=?1").run(
    r.id,
    reply,
  );
  tx.query("UPDATE work_requests SET rev=rev+1,updated_at=?2 WHERE id=?1").run(r.id, now);
  logTx(
    tx,
    "request",
    r.id,
    r.rev + 1,
    "shape_reply",
    r.created_by,
    [r.state, r.state],
    cut(text),
    null,
    now,
  );
  changedTx(tx, "request", r.id, r.chat_id, r.state, r.rev + 1, now);
  return true;
}
