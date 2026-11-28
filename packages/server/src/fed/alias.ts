/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Link aliases (hitmeup-server fed/alias.rs): each link is addressed here by
// a locally unique alias (`@alias/name`), chosen when the link is made: the
// accepting admin's choice, else derived from the peer's display name.
// Checked against the name grammar and against the routing namespace of its
// project, BEFORE anything is written: the project's own name and its other
// links' aliases. The peer's display name is never addressing authority.

import { ApiError, parseName } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { aliasTaken, freeAlias, normalizeAliases } from "@hitmeup/store/src/project/links.ts";
import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import { getProjectDb, quarantine } from "../projects.ts";
import type { AppState } from "../state.ts";

/** A name base from `s`: lower case letters, digits and `-`, at most 48. */
export function slug(s: string): string {
  const mapped = [...s].map((c) => (/^[A-Za-z0-9]$/.test(c) ? c.toLowerCase() : "-")).join("");
  return [...mapped.replace(/^-+|-+$/g, "")].slice(0, 48).join("").replace(/-+$/, "");
}

/** The alias for a new link of `db` (project `own`) to a peer named `peerName`: `wanted` (free and valid) or the first free one from the peer's name. */
export function choose(
  db: ProjectDb,
  own: string,
  wanted: string | null,
  peerName: string,
): string {
  const reserved = [own];
  if (wanted !== null) {
    const n = parseName(wanted);
    if (reserved.some((r) => r.toLowerCase() === n.toLowerCase()) || aliasTaken(db, n)) {
      throw new ApiError("name.taken", `The alias ${n} is taken here.`).withHint(
        "Choose another alias for this link.",
      );
    }
    return n;
  }
  let base = "peer";
  try {
    base = parseName(slug(peerName));
  } catch {
    base = "peer";
  }
  return freeAlias(db, base, reserved);
}

/**
 * Give every project's links that can't be addressed a free alias, before
 * the server serves. Valid aliases never change. A project whose aliases
 * can't be repaired is QUARANTINED; one that can't be opened is unreachable
 * anyway.
 */
export function normalizeAll(st: AppState): void {
  for (const p of listProjects(st.db)) {
    let db: ProjectDb;
    try {
      db = getProjectDb(st.projects, p.id);
    } catch {
      continue;
    }
    try {
      const n = normalizeAliases(db, [p.name]);
      if (n > 0) console.log(`project ${p.id}: ${n} link aliases normalized`);
    } catch (e) {
      console.error(`project ${p.id}: link aliases not normalized, quarantined:`, e);
      quarantine(st.projects, p.id, `link aliases not normalized (${String(e)})`);
    }
  }
}
