/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket that waits for the lead and that a person decides (accepts, returns,
// moves) leaves its open lead Run behind no more: the Run is retired in the
// same transaction. The migration retires the ones the stand already has.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { closeProject, openProject } from "../src/project/index.ts";
import { workLeadPending } from "../src/project/lead-runs.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL } from "./board-support.ts";
import { type LeadWorld, leadWorld } from "./lead-support.ts";
import { projectBelow } from "./migrate-support.ts";

const coordinator = (l: LeadWorld): WorkerGrant => ({
  role: "coordinator",
  agent_id: l.boss.agent,
  device_id: "d1",
  label: "coordinator",
  family: "claude",
});

const hint = (l: LeadWorld) => workerReadyHint(l.db, ALL, "app", coordinator(l), 1000);

const runOf = (l: LeadWorld) =>
  l.sql((c) =>
    c
      .query<{ state: string; why: string | null; ended_at: number | null }, []>(
        "SELECT state, why, ended_at FROM work_lead_runs WHERE ticket_id='T1'",
      )
      .get(),
  );

test("c1: a person accepts a Ticket that waits for the lead: its lead Run is retired and the hint is null", () => {
  const l = leadWorld();
  const run = l.open();
  if (run === null) throw new Error("no lead Run");
  expect(hint(l)).toBe(run.id);

  const accepted = l.b.go(l.ticket(), "accepted");
  expect([accepted.state, accepted.waits]).toEqual(["accepted", null]);
  const kept = runOf(l);
  expect(kept?.state).toBe("retired");
  expect(kept?.why).toContain("person's decision");
  expect(kept?.why).toContain("accepted");
  expect(kept?.ended_at).not.toBeNull();
  expect(workLeadPending(l.db)).toEqual([]);
  expect(hint(l)).toBeNull();
});

test("a person returns a Ticket that waits for the lead: its open lead Run is retired", () => {
  const l = leadWorld();
  const run = l.open();
  if (run === null) throw new Error("no lead Run");
  const back = l.b.go(l.ticket(), "ready");
  expect([back.state, back.waits]).toEqual(["ready", null]);
  expect(runOf(l)?.state).toBe("retired");
  expect(hint(l)).toBeNull();
});

test("the lead's own end of its claimed Run keeps the state the lead gave it", () => {
  const l = leadWorld();
  l.round({ kind: "accept", reason: "Checked.", candidate: l.candidate.id });
  expect(l.runs().map((r) => r.state)).toEqual(["done"]);
  expect(l.ticket().waits).toBeNull();
});

function seed(c: Database): void {
  c.run(`
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('A','alex','human','ACCOUNT','owner',1);
    INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
      VALUES('R1','site','Landing','building','P','M1','A',1,1);
    INSERT INTO work_tickets(id,request_id,n,title,state,waits,thread_id,created_by,created_at,updated_at)
      VALUES('T1','R1',1,'Done by a person','done',NULL,'M2','A',1,7),
            ('T2','R1',2,'Waits for the lead','review','lead','M3','A',1,1),
            ('T3','R1',3,'Waits for a person','review','person','M4','A',1,1);
    INSERT INTO work_lead_runs(id,ticket_id,ticket_rev,round,cause,state,created_at)
      VALUES ('L1','T1',1,1,'cannot_check','open',5),
             ('L2','T2',1,1,'cannot_check','open',5),
             ('L3','T3',1,1,'cannot_check','open',5);
    INSERT INTO work_lead_runs(id,ticket_id,ticket_rev,round,cause,state,created_at,ended_at)
      VALUES ('L0','T1',1,1,'cannot_check','done',4,5);`);
}

test("c2: the migration retires open lead Runs whose Ticket does not wait for the lead and leaves a pending one", () => {
  // (L0 shares round 1 with L1 only by test data; it is ended, so the live index holds.)
  const path = projectBelow(126, seed);
  closeProject(openProject(path));
  const raw = new Database(path);
  try {
    const rows = raw
      .query<{ id: string; state: string; why: string | null; ended_at: number | null }, []>(
        "SELECT id, state, why, ended_at FROM work_lead_runs ORDER BY id",
      )
      .all();
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by.L0?.state).toBe("done");
    expect(by.L1?.state).toBe("retired");
    expect(by.L1?.ended_at).toBe(7);
    expect(by.L1?.why).toContain("person's decision");
    expect(by.L1?.why).toContain("done");
    expect(by.L2).toMatchObject({ state: "open", why: null, ended_at: null });
    expect(by.L3?.state).toBe("retired");
  } finally {
    raw.close();
  }
});
