/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The landing mode of one Queue entry: the person accepting a Ticket may
// choose a mode for that Ticket; an entry without one lands as its project's
// repository binding says (work-repo-link.ts), which is direct push for a
// binding that was never given another.

import type { Database } from "bun:sqlite";
import { DEFAULT_LANDING, LANDING_ERROR, LandingMode } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";

/** The mode chosen for the Ticket of entry `id`; null when none was, or no such entry. */
export function queueOwnLandingTx(c: Database, id: number): LandingMode | null {
  const r = c
    .query<{ landing: LandingMode | null }, [number]>("SELECT landing FROM work_queue WHERE id=?1")
    .get(id);
  return r?.landing ?? null;
}

/**
 * The mode entry `id` lands with: its own, or else its repository binding's
 * (direct push when the binding is gone). An entry of a group lands on the
 * group's branch by direct push, whatever mode was chosen. Null when there is
 * no such entry.
 */
export function queueEffectiveLandingTx(c: Database, id: number): LandingMode | null {
  const r = c
    .query<{ mode: LandingMode | null }, [number]>(
      `SELECT CASE WHEN q.group_branch IS NOT NULL THEN 'direct'
                   ELSE COALESCE(q.landing, r.landing) END AS mode FROM work_queue q
         LEFT JOIN work_repos r ON r.name = q.repo COLLATE NOCASE
        WHERE q.id=?1`,
    )
    .get(id);
  return r === null ? null : (r.mode ?? DEFAULT_LANDING);
}

/** The mode entry `id` lands with (see `queueEffectiveLandingTx`). */
export function queueEffectiveLanding(db: ProjectDb, id: number): LandingMode | null {
  return read(db, (c) => queueEffectiveLandingTx(c, id));
}

/** The mode chosen for the Ticket of entry `id`; null when none was, or no such entry. */
export function queueOwnLanding(db: ProjectDb, id: number): LandingMode | null {
  return read(db, (c) => queueOwnLandingTx(c, id));
}

/**
 * Choose `mode` for the Ticket of entry `id`, or take the choice back (null:
 * the project's mode applies). The caller has checked who may. `not_found`
 * without the entry; `work_rule` for a mode that does not exist, or when the
 * entry is no longer waiting or checking (a landing already begun does not
 * change its way). Returns the effective mode.
 */
export function queueSetLanding(db: ProjectDb, id: number, mode: LandingMode | null): LandingMode {
  if (mode !== null && !LandingMode.safeParse(mode).success) {
    throw new StoreError({ kind: "work_rule", message: LANDING_ERROR });
  }
  return write(db, (c) =>
    immediate(c, (tx) => {
      const q = tx
        .query<{ phase: string }, [number]>("SELECT phase FROM work_queue WHERE id=?1")
        .get(id);
      if (q === null) throw new StoreError({ kind: "not_found" });
      const own = queueOwnLandingTx(tx, id);
      if (own !== mode) {
        if (q.phase !== "waiting" && q.phase !== "checking") {
          throw new StoreError({
            kind: "work_rule",
            message: "The landing mode cannot change once the Queue has begun to land the Ticket.",
          });
        }
        tx.query("UPDATE work_queue SET landing=?2 WHERE id=?1").run(id, mode);
      }
      return queueEffectiveLandingTx(tx, id) ?? DEFAULT_LANDING;
    }),
  );
}
