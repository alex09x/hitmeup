/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The check profile of a new Ticket that names none: the one profile the
// Request's other Tickets use, else the project's only profile, else none.

import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { rule } from "./work-sender.ts";
import { workProfiles } from "./work-setup.ts";

/**
 * The profile a new Ticket of Request `requestId` takes: the single distinct
 * name among its other non-superseded Tickets (ignoring Tickets with none)
 * when that profile exists; otherwise the project's only profile; else null.
 * Several names, or a single name with no profile, are not used.
 */
export function defaultProfile(db: ProjectDb, requestId: string): string | null {
  const names = read(db, (c) =>
    c
      .query<{ profile: string }, [string]>(
        `SELECT DISTINCT profile FROM work_tickets
          WHERE request_id = ?1 AND state <> 'superseded'
            AND profile IS NOT NULL AND profile <> ''`,
      )
      .all(requestId)
      .map((r) => r.profile),
  );
  const existing = workProfiles(db).map((p) => p.name);
  const only = names.length === 1 ? names[0] : undefined;
  if (only !== undefined && existing.includes(only)) return only;
  return existing.length === 1 ? (existing[0] ?? null) : null;
}

/** `given` when a profile was named, else the default; refused when there is none. */
export function profileForNew(db: ProjectDb, requestId: string, given: string | null): string {
  if (given !== null) return given;
  const chosen = defaultProfile(db, requestId);
  if (chosen !== null) return chosen;
  const existing = workProfiles(db).map((p) => p.name);
  throw rule(
    `No check profile could be chosen for this Ticket; pass --profile NAME (existing: ${
      existing.length === 0 ? "none" : existing.join(", ")
    }).`,
  );
}
