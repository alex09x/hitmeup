/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A draft plan checked against the project when it is stored: its profiles
// are approved ones, and every Ticket it waits for (`waits_for`) is a Ticket
// of this project.

import type { Database } from "bun:sqlite";
import { ticketByName } from "./work-blocks.ts";

/** The refusal of plan entry `n` that waits for `name`, which is no Ticket of the project. */
export const foreignWait = (n: number, name: string): string =>
  `Plan Ticket ${n} waits_for ${name}, which is not a Ticket of this project.`;

/** Why plan `plan` names a profile outside `profiles`, when it does. */
export function profileError(c: Database, plan: string, profiles: string): string | null {
  const row = c
    .query<{ n: number; profile: string }, [string, string]>(
      `SELECT t.key+1 AS n, t.value->>'profile' AS profile FROM json_each(?1) t WHERE NOT EXISTS(
        SELECT 1 FROM json_each(?2) p WHERE p.value->>'name'=t.value->>'profile' COLLATE BINARY) ORDER BY t.key LIMIT 1`,
    )
    .get(plan, profiles);
  return row === null
    ? null
    : `Plan Ticket ${row.n} profile '${row.profile}' is outside the approved profile list.`;
}

/** Why plan `plan` waits for a name that is no Ticket of this project, when it does. */
export function waitsForError(c: Database, plan: string): string | null {
  const names = c
    .query<{ n: number; name: unknown }, [string]>(
      `SELECT t.key+1 AS n, w.value AS name FROM json_each(?1) t, json_each(t.value,'$.waits_for') w
        WHERE t.type='object' ORDER BY t.key, w.key`,
    )
    .all(plan);
  for (const { n, name } of names) {
    if (typeof name !== "string" || ticketByName(c, name) === null)
      return foreignWait(n, String(name));
  }
  return null;
}

/** Why draft `plan` cannot be stored for the approved `profiles`, when it cannot. */
export const draftError = (c: Database, plan: string, profiles: string): string | null =>
  profileError(c, plan, profiles) ?? waitsForError(c, plan);
