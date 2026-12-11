/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import { now, type ProjectDb } from "./index.ts";
import { adminTx } from "./work-setup.ts";

export const PROJECT_PAUSED_WHY = "The project is paused. New work waits until it is resumed.";

export interface ProjectPause {
  paused_at: number;
  paused_by: string;
}

/** Check with the claim's writer transaction before assigning any new work. */
export function projectPauseTx(c: Database): ProjectPause | null {
  return c.query<ProjectPause, []>("SELECT paused_at, paused_by FROM project_pause").get();
}

export function projectPause(db: ProjectDb): ProjectPause | null {
  return read(db, projectPauseTx);
}

/** Pause or resume as a current project manager, ordered with claims on the same writer. */
export function setProjectPause(db: ProjectDb, by: string, paused: boolean): ProjectPause | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const at = now(db);
      if (paused) {
        const current = projectPauseTx(tx);
        if (current !== null) return current;
        tx.query(
          "INSERT INTO project_pause (singleton, paused_at, paused_by) VALUES (1, ?1, ?2)",
        ).run(at, by);
      } else if (tx.run("DELETE FROM project_pause").changes === 0) {
        return null;
      }
      event(tx, "work.waits", db.projectId, null, '{"kind":"project_pause"}', at);
      return paused ? { paused_at: at, paused_by: by } : null;
    }),
  );
}
