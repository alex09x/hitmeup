/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outbox of asks, after work_peer_outbox: what this project has to tell
// the other side of an ask (the offer, a withdrawal, a message, a state, an
// outcome), kept in order and tried again until it is acknowledged. One
// entry of an ask and direction is in flight; the next waits for it.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { retryWait } from "./proposal-sends.ts";

/** Entries of the asking project are `out`, of the asked project `in`. */
export type AskWay = "out" | "in";

/** An entry due to be sent. */
export interface AskOutbox {
  seq: number;
  link: string;
  ask: string;
  direction: AskWay;
  /** JSON: `{"kind": …}`. */
  event: string;
  attempts: number;
}

/** How long an entry that was started is left before it is tried again, ms. */
export const IN_FLIGHT_MS = 5000;

/**
 * Queue `event` of ask `ask` over `link`, due now. Over a link that is not
 * active (revoked) nothing can be told: the entry is born abandoned.
 * (Abandoned means never retried; `sent_at` stays for what the peer acknowledged.)
 */
export function enqueueAsk(
  c: Database,
  link: string,
  ask: string,
  direction: AskWay,
  event: Record<string, unknown>,
  now: number,
): number {
  const row = c
    .query<{ seq: number }, [string, string, string, string, number]>(
      `INSERT INTO work_ask_outbox(link_id,ask_id,direction,event,next_at,created_at,abandoned_at)
        VALUES(?1,?2,?3,?4,?5,?5,
          CASE WHEN EXISTS(SELECT 1 FROM links WHERE id=?1 AND state='active') THEN NULL ELSE ?5 END)
        RETURNING seq`,
    )
    .get(link, ask, direction, JSON.stringify(event), now);
  if (row === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
  return row.seq;
}

/**
 * The entries due by `now` over active links: the first unsent entry of each
 * ask and direction, when its time has come; the earliest first.
 */
export function workAskDue(db: ProjectDb, now: number, limit = 32): AskOutbox[] {
  return read(db, (c) =>
    c
      .query<AskOutbox, [number, number]>(
        `SELECT o.seq AS seq, o.link_id AS link, o.ask_id AS ask, o.direction AS direction,
                o.event AS event, o.attempts AS attempts
           FROM work_ask_outbox o JOIN links l ON l.id=o.link_id AND l.state='active'
          WHERE o.sent_at IS NULL AND o.abandoned_at IS NULL AND o.next_at<=?1
            AND o.seq=(SELECT min(p.seq) FROM work_ask_outbox p WHERE p.link_id=o.link_id
                AND p.ask_id=o.ask_id AND p.direction=o.direction
                AND p.sent_at IS NULL AND p.abandoned_at IS NULL)
          ORDER BY o.next_at, o.seq LIMIT ?2`,
      )
      .all(now, Math.max(limit, 1)),
  );
}

/**
 * Save that the send may reach the peer before touching the network; the
 * entry is not due again for a while. False when it is not due or not unsent.
 */
export function workAskStart(db: ProjectDb, seq: number, now: number): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `UPDATE work_ask_outbox SET asked_at=?2, next_at=?2+?3
            WHERE seq=?1 AND next_at<=?2 AND sent_at IS NULL AND abandoned_at IS NULL`,
        )
        .run(seq, now, IN_FLIGHT_MS).changes !== 0,
  );
}

/** The peer acknowledged entry `seq`. */
export function workAskSent(db: ProjectDb, seq: number, now: number): void {
  write(db, (c) => {
    c.query(
      `UPDATE work_ask_outbox SET sent_at=?2, last_error=NULL
        WHERE seq=?1 AND sent_at IS NULL AND abandoned_at IS NULL`,
    ).run(seq, now);
  });
}

/**
 * A failed attempt to send entry `seq` (`error`; the peer asked to wait
 * `askedMs`): it is tried again later, and the entries behind it wait.
 */
export function workAskFailed(
  db: ProjectDb,
  seq: number,
  error: string,
  askedMs: number | null,
  now: number,
): void {
  write(db, (c) => {
    const e = c
      .query<{ attempts: number }, [number]>("SELECT attempts FROM work_ask_outbox WHERE seq=?1")
      .get(seq);
    if (e === null) throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
    c.query(
      `UPDATE work_ask_outbox SET attempts=attempts+1, last_error=?2, next_at=?3
        WHERE seq=?1 AND sent_at IS NULL AND abandoned_at IS NULL`,
    ).run(seq, error, now + retryWait(e.attempts, askedMs));
  });
}

/** The entries of ask `ask` over `link` that were not sent, oldest first. */
export function workAskUnsent(db: ProjectDb, link: string, ask: string): AskOutbox[] {
  return read(db, (c) =>
    c
      .query<AskOutbox, [string, string]>(
        `SELECT seq, link_id AS link, ask_id AS ask, direction, event, attempts
           FROM work_ask_outbox WHERE link_id=?1 AND ask_id=?2 AND sent_at IS NULL AND abandoned_at IS NULL
          ORDER BY seq`,
      )
      .all(link, ask),
  );
}

/**
 * Give up the unsent entries of ask `ask` over `link` (one direction, or both
 * when null): they are marked abandoned, never as sent, and are not tried
 * again. `sent_at` stays for what the peer acknowledged.
 */
export function dropAskOutbox(
  c: Database,
  link: string,
  ask: string | null,
  direction: AskWay | null,
  now: number,
): void {
  c.query(
    `UPDATE work_ask_outbox SET abandoned_at=?4
      WHERE link_id=?1 AND (?2 IS NULL OR ask_id=?2) AND (?3 IS NULL OR direction=?3)
        AND sent_at IS NULL AND abandoned_at IS NULL`,
  ).run(link, ask, direction, now);
}
