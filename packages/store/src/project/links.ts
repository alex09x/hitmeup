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
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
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

type LinkRow = Omit<Link, "allow_dm" | "alias"> & { allow_dm: number; alias: string | null };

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
