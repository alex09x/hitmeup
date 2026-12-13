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

function seedTicket(c: Database): void {
  c.run("INSERT INTO principals(id,name,kind,created_at) VALUES ('A','Alex','human',1)");
  c.run(`INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
         VALUES ('R1','r1','Request','done','P','R1','A',1,1)`);
  c.run(`INSERT INTO work_tickets(id,request_id,n,title,state,thread_id,created_by,created_at,updated_at,lead_rounds)
         VALUES ('T1','R1',1,'Ticket','done','T1','A',1,1,2)`);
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

test("v141 preserves consecutive returns and existing lead Runs, with a fresh cumulative count", () => {
  const path = projectBelow(141, (c) => {
    seedTicket(c);
    c.run("UPDATE work_tickets SET review_returns=2 WHERE id='T1'");
    c.run(`INSERT INTO work_lead_runs(id,ticket_id,ticket_rev,round,cause,state,created_at)
           VALUES ('L1','T1',1,1,'cannot_check','done',1)`);
  });
  closeProject(openProject(path));
  const db = new Database(path);
  try {
    expect(
      db.query("SELECT state,review_returns,review_rounds FROM work_tickets WHERE id='T1'").get(),
    ).toEqual({ state: "done", review_returns: 2, review_rounds: 0 });
    expect(db.query("SELECT id,cause,state FROM work_lead_runs").all()).toEqual([
      { id: "L1", cause: "cannot_check", state: "done" },
    ]);
  } finally {
    db.close();
  }
});
