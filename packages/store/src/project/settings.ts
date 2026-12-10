/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The project layer of the work settings (no Rust counterpart): a project's
// overrides of the server's global defaults, in `project.db`. A setting the
// project does not override takes the global value. The project's owners
// and admins write them, checked in the transaction of each write.

import type { Database } from "bun:sqlite";
import { settings } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { checked, knownKey, storedTx } from "../server/settings.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { adminTx } from "./work-setup.ts";

/** Where a project's database finds the global defaults. */
export type Globals = () => settings.Settings;

// The global defaults of each open project database, by its file: code that
// holds only a connection (a transaction) finds them by the connection's file.
const globals = new Map<string, Globals>();

/** Give `db` the global defaults (set by the server when it opens the database). */
export function bindGlobals(db: ProjectDb, f: Globals): void {
  globals.set(db.path, f);
}

/** The global defaults the database of `c` sees: the server's, or the built-in ones. */
export function globalsTx(c: Database): settings.Settings {
  return globals.get(c.filename)?.() ?? settings.defaults();
}

/** The project's overrides. */
export const overridesTx = (c: Database): Partial<settings.Settings> => storedTx(c);

/** The effective value of `key` in the project of `c`. */
export function effectiveTx<K extends settings.Key>(c: Database, key: K): settings.Settings[K] {
  const own = overridesTx(c)[key];
  return (own ?? globalsTx(c)[key]) as settings.Settings[K];
}

/** Who approves plans in the project of `c`: the project's override over the global value. */
export const effectivePlanApprovalTx = (c: Database): "auto" | "person" =>
  effectiveTx(c, "plan_approval");

/** How many returns of its plan a reviewer may make per Request: the project's override over the global value. */
export const effectivePlanReviewRoundsTx = (c: Database): number =>
  effectiveTx(c, "plan_review_rounds");

/** Every effective value of the project, with its source and the global value. */
export function projectRows(db: ProjectDb): settings.ProjectRow[] {
  return read(db, (c) => {
    const own = overridesTx(c);
    const g = globalsTx(c);
    return settings.KEYS.map((key) => ({
      key,
      value: own[key] ?? g[key],
      source: own[key] === undefined ? ("global" as const) : ("project" as const),
      global: g[key],
    }));
  });
}

/** Every effective value of the project. */
export function projectSettings(db: ProjectDb): settings.Settings {
  return read(db, (c) => ({ ...globalsTx(c), ...overridesTx(c) }));
}

/** Override `key` with `v` (checked) in the project; `by` is a person who owns or administers it. */
export function setProjectSettingTx(c: Database, key: string, v: unknown, by: string, at: number) {
  const value = checked(key, v);
  adminTx(c, by);
  c.query(
    `INSERT INTO settings(key, value, updated_at, updated_by) VALUES (?1,?2,?3,?4)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at,
         updated_by=excluded.updated_by`,
  ).run(key, JSON.stringify(value), at, by);
}

/** Override `key` with `v` in the project. */
export function setProjectSetting(db: ProjectDb, key: string, v: unknown, by: string): void {
  write(db, (c) => immediate(c, (tx) => setProjectSettingTx(tx, key, v, by, now(db))));
}

/** Drop the project's override of `key`: it takes the global value again. */
export function resetProjectSetting(db: ProjectDb, key: string, by: string): void {
  knownKey(key);
  write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      tx.query("DELETE FROM settings WHERE key=?1").run(key);
    }),
  );
}
