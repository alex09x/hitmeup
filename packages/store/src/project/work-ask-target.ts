/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where an ask that comes in lands (no Rust reference). A peer's offer is a
// Request in Inbox of a group of this project, written by a person who may
// write there. The peer cannot name either: the project picks them by the
// same rule the web form uses for a new Request: a group other than «all»
// first, one with a worker team first, then one that already holds work; and
// the writer is a person with a seat there, the project's owner first.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { localGroup } from "./work-sender.ts";

/** The group and the writer an incoming ask is made as. */
export interface AskTarget {
  chat_id: string;
  actor: string;
}

/**
 * The person to write in group `chat` for this project: an active human with
 * a seat there, the owner first. The built-in group (`chat` is the project's
 * id) has no seats: every active human is in it.
 */
export function askActorTx(
  c: Database,
  projectId: string,
  chat: string,
  on?: { made: number; prefer: string },
): string | null {
  // On an existing item: its own writer first when still allowed, and in a
  // from_join group only a seat that began before the item was made (an
  // audit-enabled person sees all of the history, as senderTx allows).
  const prefer = on?.prefer ?? "";
  const made = on?.made ?? Number.MAX_SAFE_INTEGER;
  const order =
    "ORDER BY p.id=?2 DESC, p.role='owner' DESC, p.role='admin' DESC, p.created_at, p.id LIMIT 1";
  const live = "p.kind='human' AND p.removed_at IS NULL AND p.paused_at IS NULL";
  if (chat === projectId) {
    return (
      c
        .query<{ id: string }, [string, string]>(
          `SELECT p.id AS id FROM principals p WHERE ${live} AND ?1=?1 ${order}`,
        )
        .get(chat, prefer)?.id ?? null
    );
  }
  return (
    c
      .query<{ id: string }, [string, string, number]>(
        `SELECT p.id AS id FROM principals p
           JOIN group_members m ON m.principal_id=p.id AND m.group_id=?1 AND m.left_at IS NULL
                AND m.role IN ('admin','member')
           JOIN groups g ON g.id=m.group_id
          WHERE ${live} AND (g.history <> 'from_join' OR p.audit <> 0 OR m.joined_seq < ?3) ${order}`,
      )
      .get(chat, prefer, made)?.id ?? null
  );
}

/** The person who may act on Request `r` for an ask: its own writer when still allowed, else one who sees it. */
export const workAskActorOn = (
  db: ProjectDb,
  r: { chat_id: string; created_by: string; created_seq: number },
) =>
  read(db, (c) =>
    askActorTx(c, db.projectId, r.chat_id, { made: r.created_seq, prefer: r.created_by }),
  );

/**
 * The group and the person an incoming ask is made as; null when this project
 * has no place for one. A group of its own comes first; a project that has
 * only the built-in group (`#all`, the project's id: virtual, not in the
 * groups table) takes the Request there, as a Request made by hand would.
 */
export function askTargetTx(c: Database, projectId: string): AskTarget | null {
  const groups = c
    .query<{ id: string }, []>(
      `SELECT g.id AS id FROM groups g WHERE g.archived_at IS NULL
        ORDER BY g.name='all' COLLATE NOCASE, EXISTS(SELECT 1 FROM worker_teams t WHERE t.group_id=g.id) DESC,
                 EXISTS(SELECT 1 FROM work_requests w WHERE w.chat_id=g.id) DESC, g.created_at, g.id`,
    )
    .all();
  for (const { id } of groups) {
    if (!localGroup(c, id)) continue;
    const actor = askActorTx(c, projectId, id);
    if (actor !== null) return { chat_id: id, actor };
  }
  const actor = askActorTx(c, projectId, projectId);
  return actor === null ? null : { chat_id: projectId, actor };
}

/** The group and the person an incoming ask is made as. */
export const workAskTarget = (db: ProjectDb) => read(db, (c) => askTargetTx(c, db.projectId));

/** The person who may write in group `chat` for an ask (the withdrawal of one cancels its Request as them). */
export const workAskActor = (db: ProjectDb, chat: string) =>
  read(db, (c) => askActorTx(c, db.projectId, chat));
