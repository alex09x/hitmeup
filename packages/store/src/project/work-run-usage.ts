/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The last usage an ACP agent reported for a Run (hitmeup-store
// project/work_run_usage.rs; proto `usage`): the tokens of its context and
// the cost. It is reported with the Run's activity, so only the device that
// holds the live Run writes it; a later report replaces the earlier one. A
// Run that reported none has no row.

import type { Database } from "bun:sqlite";
import type { usage } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";

/** The table of build and review Runs. Names are fixed here, never input. */
export const RUNS = "work_run_usage";
/** The table of the shape (plan) Runs of Requests. */
export const SHAPES = "work_shape_run_usage";

interface Row {
  used: number;
  size: number;
  cost_amount: number | null;
  cost_currency: string | null;
}

/** Keep `u` as the usage of Run `id` in `table`. */
export function keepUsageTx(
  tx: Database,
  table: typeof RUNS | typeof SHAPES,
  id: string,
  u: usage.Usage,
): void {
  tx.query(
    `INSERT INTO ${table}(run_id,used,size,cost_amount,cost_currency) VALUES (?1,?2,?3,?4,?5)
       ON CONFLICT(run_id) DO UPDATE SET used=excluded.used, size=excluded.size,
         cost_amount=excluded.cost_amount, cost_currency=excluded.cost_currency`,
  ).run(id, u.used, u.size, u.cost?.amount ?? null, u.cost?.currency ?? null);
}

/** The usage of Run `id` in `table`, if one was reported. */
export function readUsage(
  c: Database,
  table: typeof RUNS | typeof SHAPES,
  id: string,
): usage.Usage | null {
  const r = c
    .query<Row, [string]>(
      `SELECT used,size,cost_amount,cost_currency FROM ${table} WHERE run_id=?1`,
    )
    .get(id);
  if (r === null) return null;
  const u: usage.Usage = { used: Math.max(0, r.used), size: Math.max(0, r.size) };
  if (r.cost_amount !== null && r.cost_currency !== null) {
    u.cost = { amount: r.cost_amount, currency: r.cost_currency };
  }
  return u;
}

/** The usage last reported for Run `id`, if any. */
export const workRunUsage = (db: ProjectDb, id: string) => read(db, (c) => readUsage(c, RUNS, id));

/** The usage last reported for shape Run `id`, if any. */
export const workShapeRunUsage = (db: ProjectDb, id: string) =>
  read(db, (c) => readUsage(c, SHAPES, id));
