/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the asked project tells the asking one about its Request (no Rust
// reference): every move of a Request that came in by an ask is queued in the
// `in` outbox, in order after the thread messages before it. A Request that is
// done sends the landed commits (title and SHA of each Ticket), one that is
// cancelled sends its last note; any other state is sent as it is. Nothing is
// queued for a Request that is not an ask's, or whose link is gone.

import type { Database } from "bun:sqlite";
import { originOf } from "./work-ask.ts";
import { enqueueAsk } from "./work-ask-outbox.ts";
import { CHAIN_OP, cut } from "./work-chain-lines.ts";
import { chainRequestDoneTx } from "./work-chain-trigger.ts";

/** The longest note an outcome carries (the wire limit of a note). */
const NOTE_MAX = 500;
/** The most commits an outcome lists. */

/** The commits that landed for the Tickets of Request `request`, by Ticket number. */
function landed(tx: Database, request: string): { title: string; sha: string }[] {
  return tx
    .query<{ title: string; sha: string }, [string]>(
      `SELECT t.title AS title,
              (SELECT q.head_sha FROM work_queue q WHERE q.ticket_id=t.id AND q.phase='done'
                AND q.head_sha IS NOT NULL ORDER BY q.id DESC LIMIT 1) AS sha
         FROM work_tickets t WHERE t.request_id=?1 AND t.state='done' ORDER BY t.n`,
    )
    .all(request)
    .filter((c) => c.sha !== null);
}

/** The last words written on Request `request` (not a line of its own chain asks), or null. */
function lastNote(tx: Database, request: string): string | null {
  const row = tx
    .query<{ note: string }, [string]>(
      `SELECT note FROM work_log WHERE item_kind='request' AND item_id=?1
          AND note IS NOT NULL AND trim(note)<>'' AND substr(op,1,6)<>'${CHAIN_OP}'
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(request);
  if (row === null) return null;
  return [...row.note.trim()].slice(0, NOTE_MAX).join("");
}

/** The links of Request `request`: the pull request and the release of its group. */
function linksOf(tx: Database, request: string): string[] {
  const g = tx
    .query<{ pr_url: string | null; release_url: string | null }, [string]>(
      `SELECT g.pr_url AS pr_url, g.release_url AS release_url FROM request_group_items i
         JOIN request_groups g ON g.id=i.group_id WHERE i.request_id=?1`,
    )
    .get(request);
  return [g?.pr_url ?? null, g?.release_url ?? null].filter(
    (u): u is string => u !== null && u !== "",
  );
}

/**
 * The result of Request `request` for the project whose chain rule asked for
 * it: its last note, then the landed commits and the links, cut to a note.
 */
export function chainResultTx(tx: Database, request: string): string {
  const parts: string[] = [];
  const note = lastNote(tx, request);
  if (note !== null) parts.push(note);
  for (const c of landed(tx, request)) parts.push(`${c.title} ${c.sha.slice(0, 12)}`);
  parts.push(...linksOf(tx, request));
  return cut(parts.join("\n"), NOTE_MAX);
}

/**
 * The planner of Request `request` answered it without work with `text`: the
 * project that asked is told the outcome `answered`, not `done`. Nothing is
 * queued for a Request that is not an ask's, or whose link is gone.
 */
export function askAnsweredTx(tx: Database, request: string, text: string, now: number): void {
  const o = originOf(tx, request);
  if (o === null || o.undeliverable) return;
  enqueueAsk(
    tx,
    o.link_id,
    o.ask_id,
    "in",
    { kind: "update", outcome: "answered", data: JSON.stringify({ text }) },
    now,
  );
}

/**
 * Request `request` is now in `state`: tell the project that asked for it,
 * when it was asked. Call it after the move was logged, so its note is there.
 */
export function askStateTx(tx: Database, request: string, state: string, now: number): void {
  // The project's own chain rules on Done fire for every Request, asked or not.
  if (state === "done") chainRequestDoneTx(tx, request, now);
  const o = originOf(tx, request);
  if (o === null || o.undeliverable) return;
  let event: Record<string, unknown>;
  if (state === "done") {
    // A chain ask gets the result too: it is written into its source's thread there.
    const result = o.depth > 0 ? chainResultTx(tx, request) : "";
    event = {
      kind: "update",
      outcome: "done",
      data: JSON.stringify({
        commits: landed(tx, request),
        ...(result === "" ? {} : { result }),
      }),
    };
  } else if (state === "cancelled") {
    event = {
      kind: "update",
      outcome: "cancelled",
      data: JSON.stringify({ note: lastNote(tx, request) ?? "" }),
    };
  } else {
    event = { kind: "update", state };
  }
  enqueueAsk(tx, o.link_id, o.ask_id, "in", event, now);
}
