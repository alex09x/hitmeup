/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Request that asks the lead to fix a group branch the base does not merge
// into (the Queue's red with `group_conflict`). Its title names the group and
// the conflicting paths, so the same conflict has the same title and the
// store opens it only once.

import { type GroupConflict, type Limits, ulid } from "@hitmeup/proto";
import {
  fixPrefix,
  type GroupFix,
  groupLeads,
} from "@hitmeup/store/src/project/queue-group-conflict.ts";
import { groupOfRequest } from "@hitmeup/store/src/project/request-groups.ts";
import type { Ticket } from "@hitmeup/store/src/project/work.ts";
import type { InProject } from "../projects.ts";
import * as work from "../work/core.ts";
import { codeFor } from "./work-requests.ts";

const TITLE_MAX = 200;

/** The title: the group and the conflicting paths, in a fixed order. */
export function fixTitle(group: string, paths: string[]): string {
  const named = paths.length === 0 ? "paths not named by git" : [...paths].sort().join(", ");
  return `${fixPrefix(group)} ${named}`.slice(0, TITLE_MAX);
}

/** The Request to open for `ticket`'s group conflict `c`, or null when the Ticket is in no group. */
export function groupFix(
  ip: InProject,
  ticket: Ticket,
  c: GroupConflict,
  why: string,
  limits: Limits,
  now: number,
): GroupFix | null {
  const group = groupOfRequest(ip.db, ticket.request_id);
  if (group === null) return null;
  const [, chat] = work.request(ip, ticket.request_id);
  const title = fixTitle(group.code, c.paths);
  const code = codeFor(ip, null, title);
  const text = [
    `The base branch does not merge into the branch ${c.branch} of group ${group.code}.`,
    `Conflicting paths: ${c.paths.length === 0 ? "not named by git" : c.paths.join(", ")}.`,
    "Merge the base into the group branch, resolve the conflicts and push it. The Queue lands the waiting Ticket again once the branch is up to date.",
    why,
  ].join("\n\n");
  const said = `Request ${code}: ${title}.`;
  const made = work.line(ip, chat, null, said, limits, now);
  // Addressed to the lead: the Coordinators who may work in this chat are woken by the line.
  const leads = new Set(groupLeads(ip.db, chat.id));
  const post = {
    ...made,
    recipients: made.recipients.map((r) =>
      leads.has(r.principal_id) ? { ...r, attention: "wake" as const, reason: "role" } : r,
    ),
  };
  return { group: group.code, request: { id: ulid(), code, title, text, chat_id: chat.id }, post };
}
