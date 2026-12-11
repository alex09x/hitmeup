/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Asks between projects (no Rust reference): a Ticket of this project asks a
// linked project for work through a Request there. The ask out lives here
// (work_asks) with the hold it puts on its Ticket; the origin of a Request
// that came in by an ask is work_ask_origins. Sending and ending are in
// work-ask-send.ts, receiving in work-ask-receive.ts, the thread in
// work-ask-thread.ts and the outbox in work-ask-outbox.ts.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";

/** An ask out: a Ticket (or a chain rule) asks the project over `link_id`. Open while `outcome` is null. */
export interface Ask {
  link_id: string;
  /** Made in the asking project when first sent: with the link it is the key of the offer. */
  id: string;
  /** The Ticket that asks; null for a chain ask (its source is `source_kind`/`source_id`). */
  ticket_id: string | null;
  title: string;
  text: string;
  /** The principal that asked, and the name the peer is told. */
  asker: string;
  asker_name: string;
  /** The peer's Request code and its state as last received. */
  peer_request: string | null;
  peer_state: string | null;
  /**
   * `done`, `cancelled`, `answered`, `withdrawn` or `revoked` (the link), once
   * it ended; a chain ask that was never sent is `stopped` (the depth limit) or
   * `skipped` (its link was not active).
   */
  outcome: string | null;
  /** JSON: the landed commits of `done`, the last note of `cancelled`, the `text` of `answered`. */
  outcome_data: string | null;
  created_at: number;
  updated_at: number;
  /** The ask to the same project this one objects to; null for the first of a chain. */
  previous_ask: string | null;
  /** A chain ask's source here: a `group` or a `request`, and its id; null for a Ticket's ask. */
  source_kind: ChainSourceKind | null;
  source_id: string | null;
  /** The chain rule and the event that made a chain ask; null for a Ticket's ask. */
  rule_id: string | null;
  event_key: string | null;
  /** The depth of the Request a chain ask makes over there; 0 for a Ticket's ask. */
  depth: number;
}

/** What a chain ask comes from. */
export type ChainSourceKind = "group" | "request";

/** Where a Request came in by an ask. */
export interface AskOrigin {
  request_id: string;
  link_id: string;
  ask_id: string;
  origin_project: string;
  origin_ticket: string;
  origin_title: string;
  asker: string;
  /** The link ended: the answer has nowhere to go. */
  undeliverable: boolean;
  created_at: number;
  /** The ask (over the same link) this one objects to; null for the first of a chain. */
  previous_ask: string | null;
  /** Its depth in a chain of rule asks; 0 when a Ticket asked. */
  depth: number;
  /** The name of the chain ask's source in the asking project; null when a Ticket asked. */
  chain_source: string | null;
}

/** The asks received over `link` before ask `ask` of the same chain, oldest first (not `ask` itself). */
export function originChain(c: Database, link: string, ask: string): AskOrigin[] {
  const out: AskOrigin[] = [];
  let at = originOfAsk(c, link, ask)?.previous_ask ?? null;
  while (at !== null && out.length < 1000) {
    const o = originOfAsk(c, link, at);
    if (o === null) break;
    out.unshift(o);
    at = o.previous_ask;
  }
  return out;
}

export const workAskChain = (db: ProjectDb, link: string, ask: string) =>
  read(db, (c) => originChain(c, link, ask));

export const ASK_COLS = `link_id, id, ticket_id, title, text, asker, asker_name, peer_request,
  peer_state, outcome, outcome_data, created_at, updated_at, previous_ask, source_kind, source_id,
  rule_id, event_key, depth`;

const ORIGIN_COLS = `request_id, link_id, ask_id, origin_project, origin_ticket, origin_title,
  asker, undeliverable, created_at, previous_ask, depth, chain_source`;

type OriginRow = Omit<AskOrigin, "undeliverable"> & { undeliverable: number };

const originRow = (r: OriginRow): AskOrigin => ({ ...r, undeliverable: r.undeliverable !== 0 });

/** The ask `id` out over `link`. */
export function getAsk(c: Database, link: string, id: string): Ask | null {
  return c
    .query<Ask, [string, string]>(`SELECT ${ASK_COLS} FROM work_asks WHERE link_id=?1 AND id=?2`)
    .get(link, id);
}

/** The chain asks of source `kind`/`id`, the oldest first. */
export function asksOfSource(c: Database, kind: ChainSourceKind, id: string): Ask[] {
  return c
    .query<Ask, [string, string]>(
      `SELECT ${ASK_COLS} FROM work_asks WHERE source_kind=?1 AND source_id=?2
        ORDER BY created_at, id`,
    )
    .all(kind, id);
}

/** The ask that holds Ticket `ticket` now, if one does. */
export function openAsk(c: Database, ticket: string): Ask | null {
  return c
    .query<Ask, [string]>(
      `SELECT ${ASK_COLS} FROM work_asks WHERE ticket_id=?1 AND outcome IS NULL`,
    )
    .get(ticket);
}

/** The asks of Ticket `ticket`, the newest first. */
export function asksOf(c: Database, ticket: string): Ask[] {
  return c
    .query<Ask, [string]>(
      `SELECT ${ASK_COLS} FROM work_asks WHERE ticket_id=?1 ORDER BY created_at DESC, id DESC`,
    )
    .all(ticket);
}

/** The origin of Request `request`, when it came in by an ask. */
export function originOf(c: Database, request: string): AskOrigin | null {
  const r = c
    .query<OriginRow, [string]>(`SELECT ${ORIGIN_COLS} FROM work_ask_origins WHERE request_id=?1`)
    .get(request);
  return r === null ? null : originRow(r);
}

/** The origin recorded for the ask `id` that came in over `link`. */
export function originOfAsk(c: Database, link: string, id: string): AskOrigin | null {
  const r = c
    .query<OriginRow, [string, string]>(
      `SELECT ${ORIGIN_COLS} FROM work_ask_origins WHERE link_id=?1 AND ask_id=?2`,
    )
    .get(link, id);
  return r === null ? null : originRow(r);
}

/**
 * How an open ask is named where Ticket `ticket` waits for it: the peer
 * project and the Request code once known (`B/code`).
 */
export function holdName(c: Database, a: Ask): string {
  const peer =
    c
      .query<{ name: string }, [string]>(
        "SELECT coalesce(alias,peer_name) AS name FROM links WHERE id=?1",
      )
      .get(a.link_id)?.name ?? a.link_id;
  return a.peer_request === null ? peer : `${peer}/${a.peer_request}`;
}

/** Whether Ticket `ticket` waits for an open ask: it is then neither Ready nor claimed. */
export function askHeld(c: Database, ticket: string): boolean {
  return openAsk(c, ticket) !== null;
}

/** The refusal of a start while an ask holds the Ticket. */
export function holdRefusal(c: Database, ticket: string): StoreError | null {
  const a = openAsk(c, ticket);
  return a === null ? null : new StoreError({ kind: "blocked", by: holdName(c, a) });
}

/** The ask `id` out over `link`. */
export const workAskById = (db: ProjectDb, link: string, id: string) =>
  read(db, (c) => getAsk(c, link, id));

/** The open ask of Ticket `ticket`. */
export const workOpenAsk = (db: ProjectDb, ticket: string) => read(db, (c) => openAsk(c, ticket));

/** The asks of Ticket `ticket`, the newest first. */
export const workAsks = (db: ProjectDb, ticket: string) => read(db, (c) => asksOf(c, ticket));

/** The chain asks of group or Request `id`, the oldest first. */
export const workChainAsks = (db: ProjectDb, kind: ChainSourceKind, id: string) =>
  read(db, (c) => asksOfSource(c, kind, id));

/** The origin of Request `request`. */
export const workAskOrigin = (db: ProjectDb, request: string) =>
  read(db, (c) => originOf(c, request));

/** The origin recorded for the ask `id` that came in over `link`. */
export const workAskOriginOfAsk = (db: ProjectDb, link: string, id: string) =>
  read(db, (c) => originOfAsk(c, link, id));
