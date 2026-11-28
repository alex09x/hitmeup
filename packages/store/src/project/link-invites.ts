/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Making links (hitmeup-store project/link_invites.rs): one-time invites
// (the token is stored hashed), spent by the peer's signed accept, and the
// handshakes this project starts for a code (a retry after a lost answer
// reuses the link id it recorded).
//
// An invite works only while its issuer is still an active owner or admin.
// A spent invite remembers its redeemer, so the same redeemer (project and
// signing key) retrying gets the same link back.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { COLS, insertLinkTx, type Link, type LinkRow, row } from "./links.ts";
import { issuerMayGrant } from "./membership.ts";

export interface LinkInvite {
  token_hash: string;
  share_out: string;
  allow_dm: boolean;
  created_by: string;
  created_at: number;
  expires_at: number;
}

/**
 * What an invite token opens, before any signature is checked: unused,
 * unexpired and its issuer may still link (`open`), or spent by this peer
 * project (`redeemed_by`: a retry may get its link back).
 */
export type InviteGate = { open: { issuer: string } } | { redeemed_by: string };

interface InviteRow {
  share_out: string;
  allow_dm: number;
  created_by: string;
  expires_at: number;
  used_at: number | null;
  redeemed_by: string | null;
  redeemed_key: string | null;
  link_id: string | null;
}

const inviteRow = (c: Database, tokenHash: string) =>
  c
    .query<InviteRow, [string]>(
      `SELECT share_out, allow_dm, created_by, expires_at, used_at, redeemed_by, redeemed_key, link_id
         FROM link_invites WHERE token_hash=?1`,
    )
    .get(tokenHash);

const notFound = () => new StoreError({ kind: "not_found" });

/** Store an invite. */
export function insertLinkInvite(db: ProjectDb, i: LinkInvite): void {
  write(db, (c) => {
    c.query(
      `INSERT INTO link_invites(token_hash, share_out, allow_dm, created_by, created_at, expires_at)
                 VALUES (?1,?2,?3,?4,?5,?6)`,
    ).run(i.token_hash, i.share_out, i.allow_dm ? 1 : 0, i.created_by, i.created_at, i.expires_at);
  });
}

/** What `tokenHash` opens now (null: nothing; refuse before doing any work for the caller). */
export function linkInviteGate(db: ProjectDb, tokenHash: string, now: number): InviteGate | null {
  return read(db, (c): InviteGate | null => {
    const i = inviteRow(c, tokenHash);
    if (i === null) return null;
    if (i.used_at !== null) return i.redeemed_by === null ? null : { redeemed_by: i.redeemed_by };
    if (i.expires_at > now && issuerMayGrant(c, i.created_by, "admin"))
      return { open: { issuer: i.created_by } };
    return null;
  });
}

/**
 * Spend invite `tokenHash` for peer `l.peer_project_id` signing with
 * `signer`, and store link `l` from it, in one transaction: the link gets
 * the invite's scope (what we share out), and DMs only if both sides allow
 * them. The same redeemer retrying gets the same link. `not_found` for an
 * unknown, expired or otherwise spent invite, or one whose issuer may no
 * longer link; `already_linked` when that peer already has an active link.
 */
export function acceptLinkInvite(
  db: ProjectDb,
  tokenHash: string,
  l: Link,
  signer: string,
  now: number,
): Link {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const i = inviteRow(tx, tokenHash);
      if (i === null) throw notFound();
      if (i.used_at !== null) {
        // A retry by the same redeemer: the link it made, if active.
        if (
          i.redeemed_by !== l.peer_project_id ||
          i.redeemed_key !== signer ||
          i.link_id === null
        ) {
          throw notFound();
        }
        const made = tx
          .query<LinkRow, [string]>(`SELECT ${COLS} FROM links WHERE id=?1 AND state='active'`)
          .get(i.link_id);
        if (made === null) throw notFound();
        return row(made);
      }
      if (i.expires_at <= now || !issuerMayGrant(tx, i.created_by, "admin")) throw notFound();
      tx.query(
        `UPDATE link_invites SET used_at=?2, redeemed_by=?3, redeemed_key=?4, link_id=?5
                 WHERE token_hash=?1`,
      ).run(tokenHash, now, l.peer_project_id, signer, l.id);
      // Made by the invite's issuer (validated above): it is seated in the
      // replicas of what the peer shares back.
      const link: Link = {
        ...l,
        share_out: i.share_out,
        allow_dm: i.allow_dm !== 0 && l.allow_dm,
        state: "active",
        created_at: now,
        created_by: i.created_by,
      };
      insertLinkTx(tx, link);
      return link;
    }),
  );
}

/**
 * The active link a spent invite made, if any (a retry by its redeemer is
 * checked against the keys pinned then, not new ones).
 */
export function redeemedLink(db: ProjectDb, tokenHash: string): Link | null {
  const r = read(db, (c) =>
    c
      .query<LinkRow, [string]>(
        `SELECT ${COLS} FROM links WHERE state='active' AND id =
                       (SELECT link_id FROM link_invites WHERE token_hash=?1 AND used_at IS NOT NULL)`,
      )
      .get(tokenHash),
  );
  return r === null ? null : row(r);
}

/**
 * Record (or find) the handshake we start for the code with `tokenHash`: our
 * link id for it. A retry must carry the same `intent` (what we ask for); a
 * different one is `invalid`.
 */
export function linkHandshake(
  db: ProjectDb,
  tokenHash: string,
  linkId: string,
  intent: string,
  now: number,
): string {
  const found = write(db, (c) =>
    immediate(c, (tx) => {
      tx.query(
        `INSERT OR IGNORE INTO link_handshakes(token_hash, link_id, intent, created_at)
                 VALUES (?1,?2,?3,?4)`,
      ).run(tokenHash, linkId, intent, now);
      const h = tx
        .query<{ link_id: string; intent: string }, [string]>(
          "SELECT link_id, intent FROM link_handshakes WHERE token_hash=?1",
        )
        .get(tokenHash);
      if (h === null) throw notFound();
      return h;
    }),
  );
  if (found.intent !== intent) {
    throw new StoreError({
      kind: "invalid",
      message: "a retry of this code must ask for the same groups and DMs as the first try",
    });
  }
  return found.link_id;
}
