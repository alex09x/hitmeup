/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A candidate that resolved a conflict and whose full base diff is unavailable
// goes to the lead first (a lead Run with cause cannot_check). A person is
// asked only when the lead rounds are used; with no coordinator agent the
// Ticket waits for the lead.

import { expect, test } from "bun:test";
import { resubmitWorld, type World } from "./resubmit-support.ts";

const UNAVAILABLE =
  '{"checks":[{"name":"test","exit":0}],"conflicts":[{"path":"a.ts","diff":null}]}';
const WHOLE = '{"checks":[{"name":"test","exit":0}],"conflicts":[{"path":"a.ts","diff":"x"}]}';

const leadRuns = (w: World) =>
  w.sql((c) =>
    c
      .query<{ round: number; cause: string; state: string }, []>(
        "SELECT round, cause, state FROM work_lead_runs WHERE ticket_id='T1' ORDER BY round",
      )
      .all(),
  );

const useRounds = (w: World) =>
  w.sql((c) => {
    c.query("UPDATE work_tickets SET lead_rounds=2 WHERE id='T1'").run();
    const add = c.query(
      `INSERT INTO work_lead_runs(id,ticket_id,ticket_rev,round,cause,state,why,created_at,ended_at)
         VALUES (?1,'T1',1,?2,'cannot_check','failed','no session',1,2)`,
    );
    add.run("L1", 1);
    add.run("L2", 2);
  });

const openReviews = (w: World) =>
  w.sql((c) =>
    c
      .query<{ n: number }, []>(
        "SELECT count(*) AS n FROM work_dispatch WHERE state='open' AND purpose='review'",
      )
      .get(),
  )?.n;

test("c1: an unavailable base diff opens a lead Run with cause cannot_check, not a person", () => {
  const w = resubmitWorld();
  w.who("LEAD", "coordinator", "claude", 3);
  w.built(UNAVAILABLE);
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", "lead"]);
  expect(t.note).toContain("Waits for the lead (round 1 of 2)");
  expect(t.note).toContain("full base diff");
  expect(leadRuns(w)).toEqual([{ round: 1, cause: "cannot_check", state: "open" }]);
  expect(openReviews(w)).toBe(0);
});

test("c2: a person waits, with the unavailable-diff note, only after the lead rounds are used", () => {
  const w = resubmitWorld();
  w.who("LEAD", "coordinator", "claude", 3);
  useRounds(w);
  w.built(UNAVAILABLE);
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", "person"]);
  expect(t.note).toContain(
    "The full base diff is unavailable. A person must check the resolution.",
  );
  expect(t.note).toContain("The lead used 2 of 2 rounds");
  expect(leadRuns(w).filter((r) => r.state === "open")).toEqual([]);
});

test("c3: with no coordinator agent the Ticket waits for the lead, not for a person", () => {
  const w = resubmitWorld();
  w.built(UNAVAILABLE);
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", "lead"]);
  expect(t.note).toContain("until a coordinator agent enrols");
  expect(leadRuns(w)).toEqual([]);
  expect(openReviews(w)).toBe(0);
});

test("c3: with no coordinator and the rounds used the person is asked", () => {
  const w = resubmitWorld();
  useRounds(w);
  w.built(UNAVAILABLE);
  expect(w.ticket().waits).toBe("person");
});

test("c4: a candidate with its whole diff goes to review as before", () => {
  const w = resubmitWorld();
  w.who("LEAD", "coordinator", "claude", 3);
  w.built(WHOLE);
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", null]);
  expect(leadRuns(w)).toEqual([]);
  expect(openReviews(w)).toBe(1);
});
