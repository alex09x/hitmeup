/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a principal is shown, and the address that reaches it (hitmeup-store
// project/remote_names.rs). A remote one's own name here is a key (`<project
// id>/<principal id>`, unique, never shown). Its name is what its project
// (or the owner of a group it is seated in) last said:
// - with an active link to its project: `alias/name`, shown and its address
//   (`@vendor/carol`);
// - with no such link (revoked, or a third project met in a shared group):
//   `name (no link)`, shown only. It has NO address: a bare `carol` would
//   name a local member, and a revoked link's alias may name another
//   project by now;
// - a name that is not a name by the rules, or one only ANOTHER project
//   says: shown with the link's alias, no address;
// - nothing said: its key.

import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { type Principal, principal } from "./principals.ts";

/** How a principal is shown and reached. */
export interface Shown {
  /** The name to show. */
  name: string;
  /** What reaches it by name (`dm:@…`, a mention), if anything does. */
  address: string | null;
}

/**
 * SQL: the name of the remote principal `p` in the directory of a shared
 * group this project replicates, of a group whose owner `owner` its project
 * (`=`: its own project says the name; `<>`: another project does). A member
 * that is no object, or whose name is no text, names nobody.
 */
function directory(owner: "=" | "<>"): string {
  const m = "CASE WHEN m.type = 'object' THEN m.value END";
  return `(SELECT json_extract(${m}, '$.name') FROM replica_groups rg, json_each(rg.directory, '$.members') m
           WHERE rg.owner_project_id ${owner} p.remote_project_id
             AND json_extract(${m}, '$.principal.project_id') = p.remote_project_id
             AND json_extract(${m}, '$.principal.principal_id') = p.remote_principal_id
             AND json_type(${m}, '$.name') = 'text' AND json_extract(${m}, '$.name') <> ''
           ORDER BY rg.local_group_id LIMIT 1)`;
}

/**
 * SQL: for the remote principal `?1`: (1) its name as ITS OWN PROJECT said
 * it (its seat over an active link, the directory of a group its project
 * owns, then the name a DM was opened with; only this name is part of an
 * address); (2) its name as ANOTHER project's directory says it (shown
 * only); (3) the alias of the ACTIVE link to its project.
 */
const NAME = `SELECT COALESCE(
            (SELECT s.display_name FROM remote_seats s JOIN links l ON l.id = s.link_id
               WHERE s.principal_id = p.id AND s.display_name <> '' AND l.state = 'active'
               ORDER BY s.link_id, s.group_id LIMIT 1),
            ${directory("=")},
            (SELECT remote_name FROM fed_dms WHERE remote_member = p.id AND remote_name <> ''
               ORDER BY created_at DESC, thread_id LIMIT 1)) AS own,
          ${directory("<>")} AS other,
          (SELECT alias FROM links WHERE peer_project_id = p.remote_project_id AND state = 'active') AS alias
        FROM principals p WHERE p.id = ?1 AND p.kind = 'remote'`;

/** A name by the rules (1 to 64 of `[a-z0-9_-]`, first a letter or digit). */
export const isName = (s: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s);

/** Said by another project: one safe line (no control character, no line or paragraph separator), at most 64 characters. */
const said = (n: string) =>
  [...n]
    .filter((c) => !/\p{Cc}/u.test(c) && c !== "\u{2028}" && c !== "\u{2029}")
    .slice(0, 64)
    .join("");

/** How `p` is shown and reached (see the module). */
export function shown(db: ProjectDb, p: Principal): Shown {
  if (p.kind === "a2a") {
    // An A2A agent is reached by name only while it is a REGISTERED remote
    // that is not revoked (a DM to it). A peer that only wrote to us has a
    // key for a name (`a2a/<id>`), which reaches nothing.
    const live = read(
      db,
      (c) =>
        c
          .query("SELECT 1 FROM a2a_remotes WHERE principal_id = ?1 AND revoked_at IS NULL")
          .get(p.id) !== null,
    );
    return { name: p.name, address: live ? p.name : null };
  }
  if (p.kind !== "remote") return { name: p.name, address: p.name };
  const found = read(db, (c) =>
    c
      .query<{ own: string | null; other: string | null; alias: string | null }, [string]>(NAME)
      .get(p.id),
  );
  const own = found?.own ?? null;
  const name = own ?? found?.other ?? null;
  const alias = found?.alias ?? null;
  if (name === null) return { name: p.name, address: null };
  if (alias === null) return { name: `${said(name)} (no link)`, address: null };
  if (own !== null && isName(own)) return { name: `${alias}/${own}`, address: `${alias}/${own}` };
  // Its own project's word, but no name by the rules; or only another
  // project's word for it: shown with the link's alias.
  return { name: `${said(name)} (${alias})`, address: null };
}

/** The name to show for `p` (shown). */
export const shownName = (db: ProjectDb, p: Principal) => shown(db, p).name;

/** shownName of principal `id`, if it exists. */
export function shownNameOf(db: ProjectDb, id: string): string | null {
  const p = principal(db, id);
  return p === null ? null : shownName(db, p);
}
