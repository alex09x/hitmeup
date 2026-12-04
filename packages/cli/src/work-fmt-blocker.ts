/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The structural reason a Ticket waits for the Queue because its agent's owner
// has no seat in the group (`queue_blocker` on the Ticket view): rendered as
// the server computed it, every string made safe for a terminal first.

import type { Json } from "./json.ts";
import { maybeStr } from "./json.ts";
import { line } from "./msgfmt.ts";

function parts(b: Json) {
  const g = (k: string, n = 80) => {
    const v = maybeStr(b, k);
    return v === undefined ? undefined : line(v, n);
  };
  return {
    owner: g("owner_name"),
    group: g("group_name"),
    agent: g("agent_name"),
    role: g("role", 20),
    fix: g("fix", 20),
    command: g("command", 300),
  };
}

const isObject = (b: Json | undefined): b is Json =>
  b !== null && typeof b === "object" && !Array.isArray(b);

/** The short mark for a ticket line; undefined when the Ticket has no such blocker. */
export function blockerMark(b: Json | undefined): string | undefined {
  if (!isObject(b)) return undefined;
  const p = parts(b);
  if (p.group === undefined || p.command === undefined) return undefined;
  const owner = p.owner ?? "its owner";
  if (p.fix === "add_to_project")
    return `owner ${owner} is not a member of this project, run \`${p.command}\``;
  if (p.role === "reader")
    return `owner ${owner} has only a reader seat in group ${p.group}, run \`${p.command}\``;
  return `owner ${owner} has no seat in group ${p.group}, run \`${p.command}\``;
}

/** The full line for `hmu ticket show`; undefined when the Ticket has no such blocker. */
export function blockerText(b: Json | undefined): string | undefined {
  const mark = blockerMark(b);
  if (mark === undefined || !isObject(b)) return undefined;
  const p = parts(b);
  const who = p.agent === undefined ? "" : `${p.agent} may not act: `;
  return `${who}${mark}`;
}
