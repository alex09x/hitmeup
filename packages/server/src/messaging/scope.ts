/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Token and session scopes (hitmeup-server messaging/scope.rs): what a
// service token or a narrowed agent session may do, as a list of grants.
//
// | written                  | stored (canonical)   | allows                                          |
// | `post:#ops`, `read:#OPS` | `post:g:<group id>`  | that group; a rename or reused name never retargets it |
// | `post:#all`              | `post:g:<project id>`| the built-in `#all`                             |
// | `post:#*`                | `post:#*`            | every group, `#all` included                    |
// | `post:dm`, `read:dm`     | the same             | DMs the principal is in                         |
//
// `post` doesn't imply `read`. Anything not granted is refused, and an
// unknown stored item grants nothing.

import { parseName } from "@hitmeup/proto";
import { group, groupByName } from "@hitmeup/store/src/project/groups.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { invalid } from "../errors.ts";
import { ALL, type Chat } from "./chat.ts";

const VERBS = ["post", "read"];

const bad = (s: string) =>
  invalid(
    `\`scope\`: ${JSON.stringify(s)} is post|read followed by :#group, :#* or :dm (e.g. post:#ci).`,
  );

/** Resolve written scope items to canonical ones. An unknown group is a validation error, not a silent no-op grant. */
export function canonical(db: ProjectDb, projectId: string, items: readonly string[]): string[] {
  if (items.length === 0) throw invalid('`scope` lists what the token may do, e.g. ["post:#ci"].');
  const out: string[] = [];
  for (const s of items) {
    const colon = s.indexOf(":");
    if (colon < 0) throw bad(s);
    const verb = s.slice(0, colon).toLowerCase();
    const target = s.slice(colon + 1);
    if (!VERBS.includes(verb)) throw bad(s);
    let item: string;
    if (target.toLowerCase() === "dm") item = `${verb}:dm`;
    else {
      if (!target.startsWith("#")) throw bad(s);
      const name = target.slice(1);
      if (name === "*") item = `${verb}:#*`;
      else if (name.toLowerCase() === ALL) item = `${verb}:g:${projectId}`;
      else {
        try {
          parseName(name);
        } catch {
          throw bad(s);
        }
        const g = groupByName(db, name);
        if (g === null || g.archived_at !== null)
          throw invalid(`\`scope\`: there is no group #${name}.`);
        item = `${verb}:g:${g.id}`;
      }
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/** The canonical items as people write them (`post:g:<id>` → `post:#ops`). */
export function display(db: ProjectDb, projectId: string, items: readonly string[]): string[] {
  return items.map((s) => {
    const at = s.indexOf(":g:");
    if (at < 0) return s;
    const verb = s.slice(0, at);
    const id = s.slice(at + 3);
    if (id === projectId) return `${verb}:#${ALL}`;
    const g = group(db, id);
    return g === null ? `${verb}:#?${id}` : `${verb}:#${g.name}`;
  });
}

/** Whether `scope` may upload attachment content: it holds a canonical post grant somewhere. */
export function mayUpload(scope: readonly string[] | null): boolean {
  if (scope === null) return true;
  return scope.some(
    (s) => s === "post:dm" || s === "post:#*" || (s.startsWith("post:g:") && s.length > 7),
  );
}

/** Whether `scope` allows `verb` (`read` / `post`) in `chat`; no scope allows everything. */
export function allows(scope: readonly string[] | null, verb: string, chat: Chat): boolean {
  if (scope === null) return true;
  const want = chat.kind === "dm" ? [`${verb}:dm`] : [`${verb}:#*`, `${verb}:g:${chat.id}`];
  return scope.some((s) => want.includes(s));
}
