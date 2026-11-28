/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Links to other projects (hitmeup-store project/links.rs): active links
// that pin the peer's keys and name what is shared each way, each addressed
// here by its locally unique alias. Lists are JSON text: `share_out` and
// `share_in` are group ids, `peer_keys` is `[{"key_id", "public"}]`.

import type { Database } from "bun:sqlite";
import { isUlid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { notPorted } from "../not-ported.ts";
import { immediate } from "../tx.ts";
import { syncAllTx } from "./group-directory.ts";
import { shareGroupsTx } from "./group-log.ts";
import type { ProjectDb } from "./index.ts";
import { createReplicasTx } from "./replica.ts";

export interface Link {
  id: string;
  peer_project_id: string;
  peer_name: string;
  peer_url: string;
  peer_keys: string;
  share_out: string;
  share_in: string;
  allow_dm: boolean;
  state: string;
  created_by: string | null;
  created_at: number;
  revoked_at: number | null;
  /** The peer's id for this link (a revoke names it). */
  peer_link_id: string | null;
  /**
   * The locally unique name that addresses this link (`@alias/name`),
   * chosen here: never the peer's display name as authority.
   */
  alias: string;
}

export const COLS =
  "id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in, allow_dm, state, " +
  "created_by, created_at, revoked_at, peer_link_id, alias";

/** A links row as stored. */
export type LinkRow = Omit<Link, "allow_dm" | "alias"> & { allow_dm: number; alias: string | null };

export function row(r: LinkRow): Link {
  return { ...r, allow_dm: r.allow_dm !== 0, alias: r.alias ?? "" };
}

/** The active links, inside the caller's transaction. */
export function activeTx(c: Database): Link[] {
  return c.query<LinkRow, []>(`SELECT ${COLS} FROM links WHERE state='active'`).all().map(row);
}

/**
 * Store link `l` inside the caller's transaction: what it shares out starts
 * (or keeps) its group log, what it shares in gets its local replica groups.
 * One active link per peer (`already_linked`); a taken alias is `name_taken`.
 */
export function insertLinkTx(c: Database, l: Link): void {
  if (l.alias === "") throw new StoreError({ kind: "invalid", message: "a link needs its alias" });
  const linked = c
    .query("SELECT 1 FROM links WHERE state='active' AND peer_project_id=?1")
    .get(l.peer_project_id);
  if (linked !== null && l.state === "active") throw new StoreError({ kind: "already_linked" });
  try {
    c.query(
      `INSERT INTO links(${COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)`,
    ).run(
      l.id,
      l.peer_project_id,
      l.peer_name,
      l.peer_url,
      l.peer_keys,
      l.share_out,
      l.share_in,
      l.allow_dm ? 1 : 0,
      l.state,
      l.created_by,
      l.created_at,
      l.revoked_at,
      l.peer_link_id,
      l.alias,
    );
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT")) {
      const message = e instanceof Error ? e.message : "";
      throw new StoreError({ kind: message.includes("alias") ? "name_taken" : "already_linked" });
    }
    throw e;
  }
  shareGroupsTx(c, l.share_out, l.created_at);
  createReplicasTx(c, l);
}

/** Store an active link we initiated (after the peer accepted) and close its handshake. */
export function insertLink(db: ProjectDb, l: Link): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      insertLinkTx(tx, l);
      tx.query("DELETE FROM link_handshakes WHERE link_id=?1").run(l.id);
    }),
  );
}

const isAsciiLower = (ch: string) => ch >= "a" && ch <= "z";
const isAsciiDigit = (ch: string) => ch >= "0" && ch <= "9";
const isAsciiAlnum = (ch: string) =>
  isAsciiLower(ch) || isAsciiDigit(ch) || (ch >= "A" && ch <= "Z");

/**
 * Whether `a` can address a link: a name (1-64 characters,
 * `[a-z0-9][a-z0-9_-]*`) that isn't shaped like an id.
 */
export function validAlias(a: string): boolean {
  const chars = [...a];
  const name =
    a.length >= 1 &&
    a.length <= 64 &&
    chars.every(
      (c, i) => isAsciiLower(c) || isAsciiDigit(c) || (i > 0 && (c === "_" || c === "-")),
    );
  return name && !(a.length === 26 && isUlid(a.toUpperCase()));
}

function trimDashes(s: string, start: boolean, end: boolean): string {
  let from = 0;
  let to = s.length;
  if (start) while (from < to && s[from] === "-") from++;
  if (end) while (to > from && s[to - 1] === "-") to--;
  return s.slice(from, to);
}

/**
 * An alias base from a peer's display name: lower case letters, digits and
 * `-`, at most 48 (room for a suffix); `peer` when nothing usable.
 */
export function aliasBase(peerName: string): string {
  const mapped = [...peerName].map((c) => (isAsciiAlnum(c) ? c.toLowerCase() : "-")).join("");
  const s = trimDashes(trimDashes(mapped, true, true).slice(0, 48), false, true);
  return validAlias(s) ? s : "peer";
}

/** Alias `k` (1, 2, …) from `base`: `base`, `base-2`, … at most 64. */
export function numbered(base: string, k: number): string {
  if (k === 1) return base;
  const tail = `-${k}`;
  return `${base.slice(0, Math.min(base.length, 64 - tail.length))}${tail}`;
}

/**
 * Give every active link whose alias can't address it (not a valid name,
 * id-shaped, one of `reserved`, or the upgrade's `link-<id>` placeholder) a
 * free one from its peer's name, inside the caller's transaction; how many
 * changed. Valid aliases stay.
 */
export function normalizeTx(c: Database, reserved: readonly string[]): number {
  const links = c
    .query<{ id: string; alias: string | null; peer_name: string }, []>(
      "SELECT id, alias, peer_name FROM links WHERE state='active' ORDER BY created_at, id",
    )
    .all()
    .map((l) => ({ ...l, alias: l.alias ?? "" }));
  const lowered = reserved.map((r) => r.toLowerCase());
  const held = links.map((l) => l.alias.toLowerCase());
  let n = 0;
  for (const { id, alias, peer_name } of links) {
    const placeholder = alias === `link-${id.toLowerCase()}`;
    if (validAlias(alias) && !placeholder && !lowered.includes(alias)) continue;
    const base = aliasBase(peer_name);
    let free = "";
    for (let k = 1; ; k++) {
      const a = numbered(base, k);
      if (!held.includes(a) && !lowered.includes(a)) {
        free = a;
        break;
      }
    }
    c.query("UPDATE links SET alias=?2 WHERE id=?1").run(id, free);
    held.push(free);
    n++;
  }
  return n;
}

/** Links, newest first. */
export function links(db: ProjectDb): Link[] {
  return read(db, (c) =>
    c
      .query<LinkRow, []>(`SELECT ${COLS} FROM links ORDER BY created_at DESC, id DESC`)
      .all()
      .map(row),
  );
}

/** The active link with project `peer`. */
export function activeLink(db: ProjectDb, peer: string): Link | null {
  const r = read(db, (c) =>
    c
      .query<LinkRow, [string]>(
        `SELECT ${COLS} FROM links WHERE peer_project_id=?1 AND state='active'`,
      )
      .get(peer),
  );
  return r === null ? null : row(r);
}

/**
 * The active link `which` names, inside the caller's transaction: its id,
 * else the peer's project id (canonical ids first), else its alias (locally
 * unique). Never the peer's display name.
 */
export function resolveTx(c: Database, which: string): Link | null {
  const by = ["id=?1", "peer_project_id=?1", "alias=?1 COLLATE NOCASE"];
  for (const match of by) {
    const r = c
      .query<LinkRow, [string]>(`SELECT ${COLS} FROM links WHERE state='active' AND ${match}`)
      .get(which);
    if (r !== null) return row(r);
  }
  return null;
}

/** See resolveTx. */
export function activeLinkBy(db: ProjectDb, which: string): Link | null {
  return read(db, (c) => resolveTx(c, which));
}

const ALIAS_TAKEN = "SELECT 1 FROM links WHERE state='active' AND alias=?1 COLLATE NOCASE";

/**
 * The first free alias from `base` (`base`, `base-2`, …): no active link has
 * it, and it is none of `reserved` (local project names).
 */
export function freeAlias(db: ProjectDb, base: string, reserved: readonly string[]): string {
  const lowered = reserved.map((r) => r.toLowerCase());
  return read(db, (c) => {
    const taken = c.query(ALIAS_TAKEN);
    for (let k = 1; ; k++) {
      const a = numbered(base, k);
      if (taken.get(a) === null && !lowered.includes(a.toLowerCase())) return a;
    }
  });
}

/**
 * Give active links whose alias can't address them a free one (see
 * normalizeTx), with `reserved` (this server's project names) off limits;
 * how many changed.
 */
export function normalizeAliases(db: ProjectDb, reserved: readonly string[]): number {
  return write(db, (c) => immediate(c, (tx) => normalizeTx(tx, reserved)));
}

/** Whether alias `a` is taken by an active link. */
export function aliasTaken(db: ProjectDb, a: string): boolean {
  return read(db, (c) => c.query(ALIAS_TAKEN).get(a) !== null);
}

/**
 * Revoke the active link `which` names (see resolveTx): its board
 * delegations end, and seats over it leave the directories of what it
 * shared. The link, or null if there was none.
 */
export function revokeLink(db: ProjectDb, which: string, now: number): Link | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const l = resolveTx(tx, which);
      if (l === null) return null;
      tx.query("UPDATE links SET state='revoked', revoked_at=?2 WHERE id=?1").run(l.id, now);
      revokeDelegationsTx(tx, l.id);
      const shared = tx
        .query<{ id: string }, [string]>(
          "SELECT json_extract(value, '$.id') AS id FROM json_each(?1) WHERE json_type(value, '$.id') = 'text'",
        )
        .all(l.share_out)
        .map((r) => r.id);
      syncAllTx(tx, shared, now);
      return { ...l, state: "revoked", revoked_at: now };
    }),
  );
}

/**
 * The board's part of a revoke (work_delegate runner.rs revoke_tx): every
 * open delegation over the link ends. With none open there is nothing to
 * do, as in Rust; ending one comes with the board.
 */
function revokeDelegationsTx(tx: Database, linkId: string): void {
  const open = tx
    .query(
      "SELECT 1 FROM work_delegations WHERE link_id=?1 AND state NOT IN ('cancelled','revoked','accepted','refused')",
    )
    .get(linkId);
  if (open !== null) notPorted("work_delegate.revoke_tx with an open delegation");
}
