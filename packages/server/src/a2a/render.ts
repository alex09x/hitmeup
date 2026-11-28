/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A task as the peer sees it NOW (hitmeup-server a2a/render.rs): built from
// the store at every answer, a replay included, so a message deleted or past
// its lifetime since is not shown, and nothing is served from a cache.

import {
  type A2aTask,
  a2aTaskMessages,
  messageLive,
} from "@hitmeup/store/src/project/a2a-tasks.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { attachments, message as messageById } from "@hitmeup/store/src/project/message-reads.ts";
import { type Message, type Part, taskJson } from "./codec.ts";
import type { Signer } from "./files.ts";

/** Our message `id` as the A2A message `a2aId` of task `t`, if it is still there now: its text and each live attachment as a signed file URL. */
function message(
  db: ProjectDb,
  t: A2aTask,
  id: string,
  a2aId: string,
  files: Signer,
  now: number,
): Message | null {
  const m = messageById(db, id);
  if (m === null || m.body === null || m.deleted_at !== null || !messageLive(db, id, now))
    return null;
  const parts: Part[] = [];
  if (m.body !== "")
    parts.push({
      content: { kind: "text", text: m.body },
      filename: null,
      media_type: null,
      metadata: null,
    });
  for (const a of attachments(db, id).filter((x) => x.expired_at === null)) {
    parts.push({
      content: { kind: "url", url: files(id, a.sha256) },
      filename: a.name,
      media_type: a.mime,
      metadata: null,
    });
  }
  return {
    message_id: a2aId,
    context_id: t.context_id,
    task_id: t.id,
    role: m.sender_id === t.peer_id ? "user" : "agent",
    parts,
    metadata: null,
    extensions: null,
    reference_task_ids: null,
  };
}

/**
 * Task `t` now as A2A JSON, with at most `historyLength` messages of its
 * history (the most recent; all when not given): the peer's requests and the
 * agent's answers, in order; the final answer is also the status message.
 */
export function renderTask(
  db: ProjectDb,
  t: A2aTask,
  historyLength: number | null,
  files: Signer,
  now: number,
) {
  let history: Message[] = [];
  let reply: Message | null = null;
  for (const { message_id: id, a2a_message_id: a2aId } of a2aTaskMessages(db, t.id)) {
    const m = message(db, t, id, a2aId, files, now);
    if (m === null) continue;
    if (t.final_message_id === id) reply = m;
    history.push(m);
  }
  if (historyLength !== null) {
    const keep = Math.max(historyLength, 0);
    if (history.length > keep) history = history.slice(history.length - keep);
  }
  return taskJson({ id: t.id, context_id: t.context_id, state: t.state, reply, history });
}
