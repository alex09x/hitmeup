/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a federated proposal says (hitmeup-store project/proposals.rs: the
// intent; the rest of the module comes with federation).

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { StoreError } from "../error.ts";

/** The window of a sender's rate: 10 minutes (messages.rs RATE_WINDOW_MS). */
export const RATE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Refuse a post by `sender` past `max` in the rate window: its messages
 * here (not the copies of its own proposals) and its proposals count. One
 * action on the board counts once: its further lines (an event whose
 * selectors say `more`) are not counted.
 */
export function rateTx(c: Database, sender: string, max: number, now: number): void {
  const since = now - RATE_WINDOW_MS;
  const r = c
    .query<{ n: number; oldest: number | null }, [string, number]>(
      `SELECT COUNT(*) AS n, MIN(at) AS oldest FROM (
           SELECT created_at AS at FROM messages WHERE sender_id=?1 AND created_at>?2
             AND id NOT IN (SELECT message_id FROM fed_proposals WHERE message_id IS NOT NULL)
             AND CASE WHEN kind='event' AND json_valid(selectors)
                      THEN json_extract(selectors, '$.more') IS NULL ELSE 1 END
           UNION ALL
           SELECT created_at FROM fed_proposals WHERE sender_id=?1 AND created_at>?2)`,
    )
    .get(sender, since);
  if ((r?.n ?? 0) >= max) {
    const retry = r?.oldest == null ? RATE_WINDOW_MS : r.oldest + RATE_WINDOW_MS - now;
    throw new StoreError({ kind: "rate_limited", retry_after_ms: Math.max(retry, 1) });
  }
}

/**
 * The digest of what a post says: its kind, priority, parent and body (hex
 * SHA-256 of a canonical form). The owner's copy must say the same.
 */
export function intent(
  kind: string,
  priority: string,
  replyTo: string | null,
  body: string,
): string {
  const canonical = `${kind}\n${priority}\n${replyTo ?? ""}\n${body}`;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** A JSON value read as text, as rusqlite's `Option<String>` reads it. */
function text(v: unknown, what: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  throw new StoreError({ kind: "sqlite", message: `Invalid column type at ${what}` });
}

/**
 * The intent of the post in JSON `json` at `path` (`$` for a request,
 * `$.message` for a copy), with the defaults the owner applies.
 */
export function intentAt(c: Database, json: string, path: string): string {
  const valid = c.query<{ v: number }, [string]>("SELECT json_valid(?1) AS v").get(json);
  if (!valid?.v) throw new StoreError({ kind: "invalid", message: "a post that is not JSON" });
  const r = c
    .query<{ kind: unknown; priority: unknown; reply_to: unknown; body: unknown }, [string]>(
      `SELECT json_extract(?1, '${path}.kind') AS kind, json_extract(?1, '${path}.priority') AS priority,
                   json_extract(?1, '${path}.reply_to') AS reply_to, json_extract(?1, '${path}.body') AS body`,
    )
    .get(json);
  return intent(
    text(r?.kind, "kind") ?? "text",
    text(r?.priority, "priority") ?? "normal",
    text(r?.reply_to, "reply_to"),
    text(r?.body, "body") ?? "",
  );
}

/**
 * Give proposals from before intents were kept (v38) their intent, from the
 * request they still hold (a request whose text is gone stays without one:
 * a full copy of it is then refused). proposal_proof.rs.
 */
export function backfillIntentsTx(c: Database): void {
  const rows = c
    .query<{ op_id: string; request: string }, []>(
      `SELECT op_id, request FROM fed_proposals
             WHERE intent IS NULL AND json_valid(request) AND json_type(request, '$.body') = 'text'`,
    )
    .all();
  for (const { op_id, request } of rows) {
    c.query("UPDATE fed_proposals SET intent=?2 WHERE op_id=?1").run(
      op_id,
      intentAt(c, request, "$"),
    );
  }
}
