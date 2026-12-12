/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project database with two people, and short ways to change its board
// (hitmeup-store tests/common/board.rs): for the board's tests.

import { join } from "node:path";
import { createGroup } from "../src/project/groups.ts";
import { createProject } from "../src/project/index.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import {
  type By,
  type Post,
  type Request,
  type Ticket,
  workRequest,
  workTickets,
} from "../src/project/work.ts";
import { workMoveRequest, workNewRequest, workSetSpec } from "../src/project/work-requests.ts";
import { type TicketMove, workMoveTicket, workNewTicket } from "../src/project/work-tickets.ts";
import { tempDir } from "./support.ts";

/** The built-in group of project `P1`. */
export const ALL = "P1";

const principal = (id: string, name: string) => ({
  id,
  name,
  kind: "human",
  account_id: `acc-${id}`,
  role: "member",
  audit: false,
  about: null,
  created_at: 1,
  paused_at: null,
  removed_at: null,
  roles: [],
});

/** A line with id `id` in thread `thread` of the built-in group, read by B. */
export const post = (id: string, thread: string, now: number) => lineIn(ALL, id, thread, now);

/** A line with id `id` in thread `thread` of group `chat`, read by B. */
export function lineIn(chat: string, id: string, thread: string, now: number): Post {
  return {
    msg: {
      id,
      chat_kind: "group",
      chat_id: chat,
      thread_id: thread,
      reply_to: id !== thread ? thread : null,
      sender_id: "A",
      kind: "event",
      body: `line ${id}`,
      selectors: "{}",
      refs: null,
      hops: 0,
      priority: "normal",
      deliver_by: null,
      created_at: now,
      session_id: null,
      attachments: [],
      expires_at: null,
      collect_until: null,
      remote_targets: [],
      directory: null,
      authority: null,
    },
    recipients: [{ principal_id: "B", attention: "passive", reason: null }],
    limits: { fanout: 100, inbox_wake: 100, urgent_reserve: 0, sender_rate: null },
  };
}

/** A Ticket move with the defaults of Rust's `TicketMove::default()`. */
export const move = (m: Partial<TicketMove> & { to: string }): TicketMove => ({
  waits: null,
  holder: null,
  note: null,
  body_chars: 0,
  ...m,
});

/** Project `P1` with alex (A) and bob (B). */
export function newBoard() {
  const db = createProject(join(tempDir(), "project.db"), ALL);
  insertPrincipal(db, principal("A", "alex"));
  insertPrincipal(db, principal("B", "bob"));
  let n = 100;
  const b = {
    db,
    /** A group `id` where alex and bob have a seat, with history `history`. */
    group(id: string, history: "all" | "from_join" = "all"): void {
      const g = {
        id,
        name: id.toLowerCase(),
        history,
        pins: "members" as const,
        created_by: "A",
        created_at: 1,
        archived_at: null,
      };
      createGroup(db, g, [
        ["A", "admin"],
        ["B", "member"],
      ]);
    },
    /** The next time and a new line id. */
    tick(): [number, string] {
      n += 1;
      return [n, `M${n}`];
    },
    /** alex, at `now`. */
    by(now: number): By {
      return { actor: "A", role: null, now };
    },
    /** A new Request `id` with code `code` in the built-in group, in Inbox. */
    request(id: string, code: string): Request {
      return b.requestIn(ALL, id, code);
    },
    /** A new Request `id` with code `code` in group `chat`. */
    requestIn(chat: string, id: string, code: string): Request {
      const [now, line] = b.tick();
      const r = {
        id,
        code,
        title: "Landing page",
        text: "A page that says what hitmeup is.",
        chat_id: chat,
      };
      const made = workNewRequest(db, r, b.by(now), lineIn(chat, line, line, now), null);
      if (!("done" in made)) throw new Error(`replayed: ${JSON.stringify(made)}`);
      return made.done;
    },
    /** Request `r` with the spec `spec` written (it is in Shaping). */
    spec(r: Request, spec: string): Request {
      const [now, line] = b.tick();
      return workSetSpec(
        db,
        r.id,
        r.rev,
        spec,
        b.by(now),
        lineIn(r.chat_id, line, r.thread_id, now),
      );
    },
    /** Request `r` taken from Inbox to Building (a spec written, accepted). */
    build(r: Request): Request {
      return b.moved(b.spec(b.moved(r, "shaping"), "Goal: one page."), "building");
    },
    /** A new Request in the built-in group, taken to Building. */
    building(id: string, code: string): Request {
      return b.build(b.request(id, code));
    },
    /** Request `r` moved to `to`, with a line for each of its Tickets. */
    moved(r: Request, to: string): Request {
      const [now, line] = b.tick();
      const tickets = workTickets(db, r.id).map(
        (t) => [t.id, lineIn(r.chat_id, `${line}-${t.n}`, t.thread_id, now)] as const,
      );
      const lines = {
        post: lineIn(r.chat_id, line, r.thread_id, now),
        pending_body: "the cancel waits",
        tickets,
        body_chars: 4096,
      };
      return workMoveRequest(db, r.id, r.rev, to, null, b.by(now), lines);
    },
    /** A new Ticket `id` of Request `request`, waiting for `blockedBy`. */
    ticket(id: string, request: string, blockedBy: readonly string[] = []): Ticket {
      const r = workRequest(db, request);
      if (r === null) throw new Error(`no request ${request}`);
      return b.tryTicket(id, r, blockedBy);
    },
    /** `ticket` for Request `r` as the caller read it. */
    tryTicket(
      id: string,
      r: Request,
      blockedBy: readonly string[] = [],
      profile: string | null = null,
    ): Ticket {
      const [now, line] = b.tick();
      const t = {
        id,
        request_id: r.id,
        n: r.next_ticket,
        title: "Write the page",
        text: "",
        criteria: '[{"id":"c1","text":"index.html opens"}]',
        profile,
        blocked_by: blockedBy,
      };
      const first = lineIn(r.chat_id, line, line, now);
      const parent = lineIn(r.chat_id, `${line}-p`, r.thread_id, now);
      const made = workNewTicket(db, t, r.rev, b.by(now), first, parent, null);
      if (!("done" in made)) throw new Error(`replayed: ${JSON.stringify(made)}`);
      return made.done;
    },
    /** Ticket `t` moved to `to` (held by alex when it runs). */
    go(t: Ticket, to: string): Ticket {
      return b.goAs(t, move({ to, holder: to === "running" ? "A" : null }));
    },
    /** Ticket `t` moved as `m` says. */
    goAs(t: Ticket, m: TicketMove): Ticket {
      // A Ticket made in a building Request is Ready already.
      if (m.to === "ready" && t.state === "ready" && t.waits === null) return t;
      const [now, line] = b.tick();
      return workMoveTicket(
        db,
        t.id,
        t.rev,
        m,
        b.by(now),
        lineIn(t.chat_id, line, t.thread_id, now),
      );
    },
  };
  return b;
}

export type Board = ReturnType<typeof newBoard>;
