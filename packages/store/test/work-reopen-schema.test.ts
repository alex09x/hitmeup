/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The per-Ticket count of group-review reopenings (migration v138, no Rust
// counterpart): a database written before it opens, its Tickets are kept and
// start with a count of 0.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { closeProject, openProject } from "../src/project/index.ts";
import { PROJECT } from "../src/schema/index.ts";
import { projectBelow } from "./migrate-support.ts";

interface Column {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

/** One work_tickets row of the schema before v138: every required column gets a plain value. */
function seedTicket(c: Database): void {
  c.run("PRAGMA foreign_keys=OFF");
  const cols = c
    .query<Column, []>("PRAGMA table_info(work_tickets)")
    .all()
    .filter((col) => col.notnull === 1 && col.dflt_value === null);
  const value = (col: Column): string | number => {
    if (col.name === "id") return "T1";
    if (col.name === "state") return "done";
    if (col.name === "purpose") return "build";
    if (col.name === "criteria") return "[]";
    return col.type.toUpperCase() === "INTEGER" ? 1 : "x";
  };
  c.query(
    `INSERT INTO work_tickets(${cols.map((col) => col.name).join(",")})
       VALUES (${cols.map((_, i) => `?${i + 1}`).join(",")})`,
  ).run(...cols.map(value));
  c.run("UPDATE work_tickets SET lead_rounds=2 WHERE id='T1'");
}

test("v138: a database written before it opens and its Tickets start with no group-review reopening", () => {
  const path = projectBelow(138, seedTicket);
  const before = new Database(path);
  const had = before
    .query<{ name: string }, []>("PRAGMA table_info(work_tickets)")
    .all()
    .some((col) => col.name === "group_reopens");
  before.close();
  expect(had).toBe(false);
  closeProject(openProject(path));
  const db = new Database(path);
  const v = db
    .query<{ value: string }, []>("SELECT value FROM meta WHERE key='schema_version'")
    .get();
  expect(Number(v?.value)).toBe(PROJECT[PROJECT.length - 1]?.[0] ?? 0);
  expect(PROJECT.some(([version]) => version === 138)).toBe(true);
  expect(db.query("SELECT id, state, lead_rounds, group_reopens FROM work_tickets").all()).toEqual([
    { id: "T1", state: "done", lead_rounds: 2, group_reopens: 0 },
  ]);
  db.close();
});

test("v139: existing groups start with no pending group-review reopen refusal", () => {
  const path = projectBelow(139, (c) => {
    c.run(`INSERT INTO request_groups(id, seq, code, state, reason, decision_id, created_at,
             created_by, updated_at, end_note)
           VALUES ('G1', 1, 'g1', 'working', 'Together.', 'D1', 1, 'A', 1, 'A fix is open.')`);
  });
  closeProject(openProject(path));
  const db = new Database(path);
  expect(
    db.query("SELECT state, end_note, pending_reopen_refusal FROM request_groups").get(),
  ).toEqual({ state: "working", end_note: "A fix is open.", pending_reopen_refusal: null });
  db.close();
});
