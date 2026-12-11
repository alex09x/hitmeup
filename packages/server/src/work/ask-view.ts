/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The cross-project ask as the API shows it (no Rust reference). The Ticket
// in the asking project shows the ask (who it waits for, the state of that
// Request, the outcome); the Request in the asked project shows its origin
// and the thread. B's views carry nothing of A beyond the ask, the Ticket's
// name and title, the asker's name, and the thread.

import { read } from "@hitmeup/store/src/conn.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { links } from "@hitmeup/store/src/project/links.ts";
import {
  type Ask,
  asksOfSource,
  type ChainSourceKind,
  workAskOrigin,
  workAsks,
  workOpenAsk,
} from "@hitmeup/store/src/project/work-ask.ts";
import {
  type AskMessage,
  workAskThread,
  workAskThreadOfRequest,
} from "@hitmeup/store/src/project/work-ask-thread.ts";
import { workChainLines } from "@hitmeup/store/src/project/work-chain-lines.ts";

type Json = Record<string, unknown>;

/** The stored outcome as the API names it. */
const OUTCOME: Record<string, string> = { revoked: "link_revoked" };

function data(a: Ask): Json {
  if (a.outcome_data === null) return {};
  try {
    const v: unknown = JSON.parse(a.outcome_data);
    return typeof v === "object" && v !== null ? (v as Json) : {};
  } catch {
    return {};
  }
}

/** The name the asked project has here (its link's alias), or its link id. */
export function peerName(db: ProjectDb, link: string): string {
  return links(db).find((l) => l.id === link)?.alias ?? link;
}

/** One ask of a Ticket as its page shows it. */
export function askShown(db: ProjectDb, a: Ask): Json {
  const d = data(a);
  const name = peerName(db, a.link_id);
  const commits = Array.isArray(d.commits) ? d.commits : [];
  return {
    id: a.id,
    project: name,
    waits_for: a.peer_request === null ? null : `${name}/${a.peer_request}`,
    state: a.peer_state,
    open: a.outcome === null,
    outcome: a.outcome === null ? null : (OUTCOME[a.outcome] ?? a.outcome),
    commits,
    note: typeof d.note === "string" ? d.note : null,
    answer: a.outcome === "answered" && typeof d.text === "string" ? d.text : null,
    previous: a.previous_ask,
  };
}

/** The ask Ticket `ticket` waits for, else its newest ended one; null when it asked none. */
export function askOfTicket(db: ProjectDb, ticket: string): Ask | null {
  return workOpenAsk(db, ticket) ?? workAsks(db, ticket)[0] ?? null;
}

/** The Ticket's ask for its view; null when it asked none. */
export function askView(db: ProjectDb, ticket: string): Json | null {
  const a = askOfTicket(db, ticket);
  return a === null ? null : askShown(db, a);
}

/** Why a Backlog Ticket waits for an open ask: `waits for B/code (building)`. */
export function askWait(db: ProjectDb, ticket: string): string | null {
  const a = workOpenAsk(db, ticket);
  if (a === null) return null;
  const v = askShown(db, a);
  const who = String(v.waits_for ?? v.project);
  return a.peer_state === null ? `Waits for ${who}.` : `Waits for ${who} (${a.peer_state}).`;
}

/** Where a Request came in by an ask: nothing of the asking project but what the ask says. */
export function originView(db: ProjectDb, request: string): Json | null {
  const o = workAskOrigin(db, request);
  if (o === null) return null;
  return {
    ask: o.ask_id,
    project: o.origin_project,
    ticket: { name: o.origin_ticket, title: o.origin_title },
    asked_by: o.asker,
    answer_lost: o.undeliverable,
  };
}

/**
 * What the chain rules of the project did for the card of group or Request
 * `id`: for each rule's ask, the project it went to, where the answer stands,
 * and the lines written on the card (what was sent, why not, how it ended).
 */
export function chainView(db: ProjectDb, kind: ChainSourceKind, id: string): Json[] {
  const lines = workChainLines(db, kind, id);
  return read(db, (c) => asksOfSource(c, kind, id)).map((a) => {
    const name = peerName(db, a.link_id);
    const v = askShown(db, a);
    return {
      rule: a.rule_id,
      ask: a.id,
      project: name,
      depth: a.depth,
      request: v.waits_for,
      // `sent` while the answer is awaited; the outcome once it ended (`stopped`, `skipped`, `done`, …).
      state: v.outcome ?? "sent",
      peer_state: a.peer_state,
      lines: lines
        .filter((l) => l.ask_id === a.id && l.link_id === a.link_id)
        .map((l) => ({ kind: l.kind, text: l.text })),
    };
  });
}

/** A thread message as both sides show it. */
export const messageShown = (m: AskMessage): Json => ({
  message: m.id,
  author: { name: m.author, project: m.author_project },
  body: m.text,
  pos: m.position,
  at: m.created_at,
});

/** The thread of the ask Request `request` came in by; empty when it came by none. */
export const requestThread = (db: ProjectDb, request: string): Json[] =>
  workAskThreadOfRequest(db, request).map(messageShown);

/** The thread of `ask` over `link`. */
export const threadOf = (db: ProjectDb, link: string, ask: string): Json[] =>
  workAskThread(db, link, ask).map(messageShown);
