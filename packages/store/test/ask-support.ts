/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Two boards (two project databases) with a link between them, and a pump
// that carries the ask outbox of one to the other as the signed path will.

import { read, write } from "../src/conn.ts";
import { type Ticket, workTicketById } from "../src/project/work.ts";
import {
  enqueueAsk,
  workAskDue,
  workAskSent,
  workAskStart,
} from "../src/project/work-ask-outbox.ts";
import { workReceiveAsk, workReceiveAskUpdate } from "../src/project/work-ask-receive.ts";
import { type NewAsk, workSendAsk } from "../src/project/work-ask-send.ts";
import { workReceiveAskAck, workReceiveAskMessage } from "../src/project/work-ask-thread.ts";
import { type Board, lineIn, newBoard } from "./board-support.ts";

/** The link of the asking board to the asked one, and the other way. */
export const LA = "LA";
export const LB = "LB";

/** Add link `id` to `peer` on board `b`, in `state`. */
export function link(b: Board, id: string, peer: string, state = "active"): void {
  write(b.db, (c) =>
    c.run(
      `INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in,
         allow_dm, state, created_by, created_at, peer_link_id)
       VALUES ('${id}', 'PEER', '${peer}', 'https://peer', '[]', '[]', '[]', 0, '${state}', 'A', 1, 'PL')`,
    ),
  );
}

/** A board A with Request `site` in Building and Ticket T1 Ready, linked to a board B. */
export function pair() {
  const a = newBoard();
  const b = newBoard();
  link(a, LA, "shop-b");
  link(b, LB, "shop-a");
  a.building("R1", "site");
  const t = a.go(a.ticket("T1", "site"), "ready");
  return { a, b, t };
}

/** Ticket `t` of board `a` asks over link LA as ask `id`. */
export function ask(a: Board, t: Ticket, id = "K1", over: Partial<NewAsk> = {}) {
  const [now, line] = a.tick();
  const fresh = workTicketById(a.db, t.id) ?? t;
  return workSendAsk(
    a.db,
    t.id,
    { id, link: LA, revision: fresh.rev, title: "Need an API", text: "Add /v1/x please.", ...over },
    a.by(now),
    lineIn(t.chat_id, line, t.thread_id, now),
  );
}

/** Board `b` hears the peer's update of ask `id` (as its outbox would carry it). */
export function tell(
  b: Board,
  link: string,
  id: string,
  u: {
    request?: string | undefined;
    state?: string | undefined;
    outcome?: string | undefined;
    data?: string | undefined;
  },
  now: number,
): boolean {
  return workReceiveAskUpdate(
    b.db,
    {
      link,
      id,
      request: u.request ?? null,
      state: u.state ?? null,
      outcome: u.outcome ?? null,
      data: u.data ?? null,
    },
    null,
    now,
  );
}

/** Queue the update of ask `id` that `b` (the asked board) sends to the asking one. */
export function queueUpdate(b: Board, id: string, u: Record<string, unknown>, now: number): void {
  write(b.db, (c) => enqueueAsk(c, LB, id, "in", { kind: "update", ...u }, now));
}

let n = 0;

/** Send what `from` has due to `to` (which knows the same ask over `toLink`); the kinds sent, in order. */
export function pump(from: Board, to: Board, toLink: string, now: number): string[] {
  const kinds: string[] = [];
  for (let round = 0; round < 20; round++) {
    const due = workAskDue(from.db, now);
    if (due.length === 0) break;
    for (const e of due) {
      if (!workAskStart(from.db, e.seq, now)) continue;
      const ev = JSON.parse(e.event) as Record<string, string | number | boolean | null>;
      n += 1;
      if (ev.kind === "offer") {
        workReceiveAsk(
          to.db,
          {
            link: toLink,
            id: e.ask,
            origin_project: "shop-a",
            ticket_name: String(ev.ticket_name),
            ticket_title: String(ev.ticket_title),
            title: String(ev.title),
            text: String(ev.text),
            asker: String(ev.asker),
            previous: typeof ev.previous === "string" ? ev.previous : null,
            // The chain fields of an offer a chain rule sent (an object, apart from the flat ones).
            chain:
              (JSON.parse(e.event) as { chain?: { depth: number; source: string } }).chain ?? null,
          },
          to.by(now),
          lineIn("P1", `RL${n}`, `RL${n}`, now),
        );
      } else if (ev.kind === "message") {
        workReceiveAskMessage(
          to.db,
          toLink,
          e.ask,
          {
            id: String(ev.id),
            author: String(ev.author),
            author_project: String(ev.author_project),
            text: String(ev.text),
            position: ev.position === null ? null : Number(ev.position),
            question: ev.question === true,
            created_at: Number(ev.created_at),
          },
          now,
        );
      } else if (ev.kind === "ack") {
        workReceiveAskAck(to.db, toLink, e.ask, String(ev.id), Number(ev.position));
      } else if (ev.kind === "update") {
        tell(
          to,
          toLink,
          e.ask,
          {
            request: ev.request === null ? undefined : String(ev.request),
            state: ev.state === null ? undefined : String(ev.state),
            outcome: ev.outcome === null ? undefined : String(ev.outcome),
            data: ev.data === null ? undefined : String(ev.data),
          },
          now,
        );
      }
      workAskSent(from.db, e.seq, now);
      kinds.push(String(ev.kind));
    }
  }
  return kinds;
}

/** The rows of `sql` on board `b`. */
export const rows = <T>(b: Board, sql: string): T[] => read(b.db, (c) => c.query<T, []>(sql).all());
