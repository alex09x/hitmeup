/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The chain of asks (xtalk): a new ask may refer to the previous ask of the
// same Ticket to the same project (an objection). The new thread starts with
// the old thread's messages, and the reference is kept on both sides so the
// rounds can be counted. The rules are the same on both sides: the referred
// ask must be known here, over the same link, and the chain must not pass
// `CHAIN_MAX`.

import type { Database } from "bun:sqlite";
import { ask as proto } from "@hitmeup/proto";
import { refuseIfReachedTx } from "./work-ask-rounds.ts";
import { rule } from "./work-sender.ts";

/** Why the asking side refuses reference `previous` of a new ask of `ticket` over `link`; throws a work rule. Returns the chain length of the new ask. */
export function checkPreviousSent(
  tx: Database,
  link: string,
  ticket: string,
  previous: string,
): number {
  const at = (l: string, id: string) =>
    tx
      .query<{ ticket_id: string; previous_ask: string | null }, [string, string]>(
        "SELECT ticket_id, previous_ask FROM work_asks WHERE link_id=?1 AND id=?2",
      )
      .get(l, id);
  const prev = at(link, previous);
  if (prev === null) {
    const other = tx
      .query<{ n: number }, [string]>("SELECT 1 AS n FROM work_asks WHERE id=?1 LIMIT 1")
      .get(previous);
    throw rule(
      other === null
        ? "The previous ask is not known here."
        : "The previous ask went to another project: an objection goes to the same project.",
    );
  }
  if (prev.ticket_id !== ticket) throw rule("The previous ask belongs to another Ticket.");
  // A chain that hit the round limit takes no new ask: a person decides.
  refuseIfReachedTx(tx, link, previous);
  let n = 2;
  for (let p = prev.previous_ask; p !== null && n <= 1000; p = at(link, p)?.previous_ask ?? null) {
    n += 1;
  }
  return limit(n);
}

/** The same for an offer that refers to `previous`, over `link`: the ask must have come in over that link. Returns the chain length. */
export function checkPreviousReceived(tx: Database, link: string, previous: string): number {
  const at = (id: string) =>
    tx
      .query<{ previous_ask: string | null }, [string, string]>(
        "SELECT previous_ask FROM work_ask_origins WHERE link_id=?1 AND ask_id=?2",
      )
      .get(link, id);
  const prev = at(previous);
  if (prev === null) {
    throw rule("The ask refers to an ask this project did not receive from your project.");
  }
  refuseIfReachedTx(tx, link, previous);
  let n = 2;
  for (let p = prev.previous_ask; p !== null && n <= 1000; p = at(p)?.previous_ask ?? null) n += 1;
  return limit(n);
}

function limit(n: number): number {
  if (n > proto.CHAIN_MAX) {
    throw rule(
      `An ask refers back to at most ${proto.CHAIN_MAX - 1} earlier asks; this chain is too long.`,
    );
  }
  return n;
}

/** The messages of the thread of ask `from` become the first messages of the thread of ask `to` over `link`, with their ids, authors and positions. */
export function copyThreadTx(tx: Database, link: string, from: string, to: string): void {
  tx.query(
    `INSERT INTO work_ask_messages(link_id,ask_id,id,author,author_project,position,text,created_at)
      SELECT link_id, ?3, id, author, author_project, position, text, created_at
        FROM work_ask_messages WHERE link_id=?1 AND ask_id=?2`,
  ).run(link, from, to);
}
