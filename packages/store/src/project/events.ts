/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The per-project event log behind `/v1/stream` (hitmeup-store
// project/events.rs, and `event()` of messages.rs). Payloads hold ids and
// state only; message bodies are read at send time, so a deleted message
// never comes back on replay.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { onEvent } from "./group-log.ts";
import type { ProjectDb } from "./index.ts";

/** One event. */
export interface Event {
  /** Position in the project's log. */
  seq: number;
  /** `message.created`, `delivery.updated`, … */
  kind: string;
  /** The object it is about. */
  object_id: string;
  /** Audience hint (`group:<id>`, `dm:<id>`, `principal:<id>`). */
  audience: string | null;
  /** JSON of ids and state. */
  payload: string;
  /** Time, unix ms. */
  created_at: number;
}

/** Append an event inside the caller's transaction; its seq. */
export function event(
  c: Database,
  kind: string,
  objectId: string,
  audience: string | null,
  payload: string,
  at: number,
): number {
  const seq = Number(
    c
      .query(
        "INSERT INTO events(type, object_id, audience, payload, created_at) VALUES (?1,?2,?3,?4,?5)",
      )
      .run(kind, objectId, audience, payload, at).lastInsertRowid,
  );
  // A shared group's replicated mutation gets its gseq here, in the same
  // transaction (group-log.ts). A creation is logged by its caller once the
  // message row exists (its seq comes from this event).
  if (audience !== null && kind !== "message.created") onEvent(c, audience, kind, objectId, at);
  return seq;
}

/** Events with seq greater than `after`, oldest first, at most `limit`. */
export function eventsAfter(db: ProjectDb, after: number, limit: number): Event[] {
  return read(db, (c) =>
    c
      .query<Event, [number, number]>(
        `SELECT seq, type AS kind, object_id, audience, payload, created_at FROM events
                 WHERE seq > ?1 ORDER BY seq LIMIT ?2`,
      )
      .all(after, Math.max(limit, 1)),
  );
}

/** The newest seq (0 for an empty log). */
export function lastEventSeq(db: ProjectDb): number {
  return read(
    db,
    (c) =>
      c.query<{ s: number }, []>("SELECT COALESCE(MAX(seq), 0) AS s FROM events").get()?.s ?? 0,
  );
}

/**
 * The oldest retained seq (0 for an empty log); a cursor older than this
 * minus one can't be resumed.
 */
export function firstEventSeq(db: ProjectDb): number {
  return read(
    db,
    (c) =>
      c.query<{ s: number }, []>("SELECT COALESCE(MIN(seq), 0) AS s FROM events").get()?.s ?? 0,
  );
}
