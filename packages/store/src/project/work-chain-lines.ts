/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lines a chain ask writes on its source card (no Rust reference): where
// the request went, why it was not sent, and how it ended with its result. A
// chain ask holds no Ticket, so its end moves nothing: it is written here.
// One line of each kind per ask: a repeated event or update writes nothing.
// On a Request the line is also its journal entry, and a message in its
// thread when the caller gives one. A group has no thread of its own: its
// line is a message in the thread of the group's first Request.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { isKind } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { type By, changedTx, logTx, type Post, type Request, requestTx } from "./work.ts";
import { type Ask, type ChainSourceKind, holdName } from "./work-ask.ts";
import { lineTx } from "./work-run-end.ts";
import { senderTx } from "./work-sender.ts";

/** One line on a source card. */
export interface ChainLine {
  seq: number;
  source_kind: ChainSourceKind;
  source_id: string;
  link_id: string;
  ask_id: string;
  /** `sent`, `stopped`, `skipped`, or how the ask ended (`done`, `cancelled`, …). */
  kind: string;
  text: string;
  /** The message in the Request's thread, when one was written. */
  message_id: string | null;
  created_at: number;
}

/** The journal ops of chain lines start with this; they are not the Request's own words. */
export const CHAIN_OP = "chain_";

/** The longest line, in characters (the wire limit of a note). */
const LINE_MAX = 500;

/** `text` cut to `max` characters, with `…` when it was longer. */
export function cut(text: string, max = LINE_MAX): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return `${chars
    .slice(0, max - 1)
    .join("")
    .trimEnd()}…`;
}

/** Post `post` when it is a line in Request `r`'s thread that its sender may still write. */
function usable(
  db: ProjectDb | null,
  tx: Database,
  r: { chat_id: string; thread_id: string; created_seq: number },
  by: By,
  post: Post | null,
): Post | null {
  if (post === null || db === null || post.msg.thread_id !== r.thread_id) return null;
  try {
    senderTx(tx, db.projectId, r.chat_id, by, r.created_seq);
    return post;
  } catch (e) {
    if (!isKind(e, "forbidden") && !isKind(e, "work_rule")) throw e;
    return null;
  }
}

/** The code of group `id` (its id when it is not here). */
const groupCode = (tx: Database, id: string): string =>
  tx.query<{ code: string }, [string]>("SELECT code FROM request_groups WHERE id=?1").get(id)
    ?.code ?? id;

/**
 * The Request whose thread takes the lines of source `kind`/`id`: the Request
 * itself, or the first Request of a group (a group has no thread of its own:
 * its card's thread is the one of the Request that leads it). Null when the
 * source is not here, or the group holds no Request.
 */
export function chainThreadTx(tx: Database, kind: ChainSourceKind, id: string): Request | null {
  const request =
    kind === "request"
      ? id
      : tx
          .query<{ request_id: string }, [string]>(
            `SELECT request_id FROM request_group_items WHERE group_id=?1
              ORDER BY position, request_id LIMIT 1`,
          )
          .get(id)?.request_id;
  if (request === undefined) return null;
  const r = requestTx(tx, request);
  return r === null || r.id !== request ? null : r;
}

/** {@link chainThreadTx} for a caller that makes the line of a chain ask. */
export const workChainThread = (db: ProjectDb, kind: ChainSourceKind, id: string): Request | null =>
  read(db, (c) => chainThreadTx(c, kind, id));

/**
 * Write line `kind` of chain ask `a` on its source card, saying `text`, once:
 * on the card, and (when `post` is a line the sender may write there) as a
 * message in the thread of the source Request or of the group's first Request.
 * Whether it was written (false: that line was there already).
 */
export function chainLineTx(
  db: ProjectDb | null,
  tx: Database,
  a: Ask,
  kind: string,
  text: string,
  by: By,
  post: Post | null,
  max = LINE_MAX,
): boolean {
  if (a.source_kind === null || a.source_id === null) return false;
  const body = cut(text, max);
  const made = tx
    .query(
      `INSERT OR IGNORE INTO work_chain_lines(source_kind,source_id,link_id,ask_id,kind,text,created_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7)`,
    )
    .run(a.source_kind, a.source_id, a.link_id, a.id, kind, body, by.now);
  if (made.changes === 0) return false;
  const r = chainThreadTx(tx, a.source_kind, a.source_id);
  if (r === null) return true;
  const written = usable(db, tx, r, by, post);
  // In a Request's thread a group's line says which group it is about.
  const head = a.source_kind === "group" ? `Group ${groupCode(tx, a.source_id)}: ` : "";
  const line =
    written === null || db === null
      ? null
      : lineTx(db, tx, written, head + body, max + [...head].length);
  if (line !== null) {
    tx.query(
      "UPDATE work_chain_lines SET message_id=?3 WHERE link_id=?1 AND ask_id=?2 AND kind=?4",
    ).run(a.link_id, a.id, line, kind);
  }
  // The journal of a Request holds its own lines; a group's line is on the group's card.
  if (a.source_kind !== "request") return true;
  logTx(
    tx,
    "request",
    r.id,
    r.rev,
    `${CHAIN_OP}${kind}`,
    by.actor,
    [r.state, r.state],
    body,
    line,
    by.now,
  );
  changedTx(tx, "request", r.id, r.chat_id, r.state, r.rev, by.now);
  return true;
}

/** The text of a chain ask's end, from the JSON data of the peer's update. */
export function endText(outcome: string, data: string | null): string {
  let d: Record<string, unknown> = {};
  try {
    const v: unknown = data === null ? null : JSON.parse(data);
    if (v !== null && typeof v === "object") d = v as Record<string, unknown>;
  } catch {
    d = {};
  }
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (outcome === "done") {
    const result = str(d.result);
    if (result !== "") return result;
    const commits = Array.isArray(d.commits)
      ? (d.commits as { title?: unknown; sha?: unknown }[])
      : [];
    return commits.map((c) => `${str(c.title)} ${str(c.sha).slice(0, 12)}`.trim()).join("\n");
  }
  if (outcome === "cancelled") return str(d.note);
  if (outcome === "answered") return str(d.text);
  return "";
}

/** The words of each end of a chain ask on its source card. */
const ENDED: Record<string, string> = {
  done: "is done",
  cancelled: "was cancelled",
  answered: "was answered without work",
  withdrawn: "was withdrawn",
  revoked: "ended: the link was revoked",
};

/** Chain ask `a` ended with `outcome` (`data`: the peer's JSON): the line on its source card. */
export function chainEndTx(
  db: ProjectDb | null,
  tx: Database,
  a: Ask,
  outcome: string,
  data: string | null,
  by: By,
  post: Post | null,
): void {
  const words = endText(outcome, data);
  const head = `The request to ${holdName(tx, a)} ${ENDED[outcome] ?? outcome}`;
  // The heading is not part of the peer's words (already bounded): the line may hold both.
  const max = [...head].length + 1 + LINE_MAX;
  chainLineTx(db, tx, a, outcome, words === "" ? `${head}.` : `${head}:\n${words}`, by, post, max);
}

/** The peer's Request of chain ask `a` moved: streams are told its source changed. */
export function chainMovedTx(tx: Database, a: Ask, now: number): void {
  if (a.source_kind !== "request" || a.source_id === null) return;
  const r = requestTx(tx, a.source_id);
  if (r !== null) changedTx(tx, "request", r.id, r.chat_id, r.state, r.rev, now);
}

/** The lines on the card of group or Request `id`, oldest first. */
export const workChainLines = (db: ProjectDb, kind: ChainSourceKind, id: string): ChainLine[] =>
  read(db, (c) =>
    c
      .query<ChainLine, [string, string]>(
        `SELECT seq, source_kind, source_id, link_id, ask_id, kind, text, message_id, created_at
           FROM work_chain_lines WHERE source_kind=?1 AND source_id=?2 ORDER BY seq`,
      )
      .all(kind, id),
  );
