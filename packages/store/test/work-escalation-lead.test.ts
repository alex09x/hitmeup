/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where a Ticket goes when reviews cannot settle it: a stronger build that
// failed review, no stronger agent, or a review that cannot check the
// criteria go to the lead (a lead Run opens) while lead rounds remain and an
// agent can take the coordinator role. Otherwise the Ticket waits for a
// person; at the limit its note carries the round summary. Conflict reviews
// and the review failures that need a person keep waiting for one.

import { expect, test } from "bun:test";
import { noStronger } from "@hitmeup/proto";
import { requestGroup } from "../src/project/request-groups.ts";
import { sweepEnds } from "../src/project/request-groups-end.ts";
import { BASE, GREEN, resubmitWorld, sha, type World } from "./resubmit-support.ts";

/** A fix by the builder that ends green with head `h`: the Ticket's new candidate. */
function rebuilt(w: World, h: string) {
  w.end(w.fix(), w.builder, {
    kind: "result",
    base_sha: BASE,
    head_sha: sha(h),
    ref_name: "hmu/t1",
    facts: GREEN,
    green: true,
    author: { name: "Bob", email: "bob@example.org" },
  });
}

/** A review of the candidate that ends with `outcome`. */
function review(w: World, outcome: "not_met" | "cannot_check") {
  const build = w.run(w.ticket().candidate_id ?? "");
  const run = w.claim("review", w.reviewer, build.id);
  w.end(run, w.reviewer, {
    kind: "review",
    candidate: build.id,
    base_sha: build.base_sha ?? "",
    head_sha: build.head_sha ?? "",
    verdict: JSON.stringify({
      criteria: [{ id: "c1", outcome, reason: "tests were not run" }],
    }),
    outcome,
  });
}

/** An existing Ticket already marked for a stronger fix under the old policy. */
function escalated(w: World) {
  // Exercise the return policy before the independent cumulative review cap.
  w.sql((c) =>
    c.run(
      "INSERT INTO settings(key,value,updated_at,updated_by) VALUES ('max_review_rounds','5',1,'O')",
    ),
  );
  w.built();
  review(w, "not_met");
  rebuilt(w, "b");
  review(w, "not_met");
  rebuilt(w, "c");
  w.sql((c) =>
    c.run(
      "UPDATE work_tickets SET state='ready', waits=NULL, escalated=1, fix_source_id=candidate_id, candidate_id=NULL WHERE id='T1'",
    ),
  );
}

const dispatch = (w: World) =>
  w.sql((c) =>
    c.query<{ n: number }, []>("SELECT count(*) AS n FROM work_dispatch WHERE state='open'").get(),
  )?.n;

const leadRuns = (w: World) =>
  w.sql((c) =>
    c
      .query<{ round: number; cause: string; state: string }, []>(
        "SELECT round, cause, state FROM work_lead_runs WHERE ticket_id='T1' ORDER BY round",
      )
      .all(),
  );

/** A world with an agent of the coordinator role. */
function withLead(): World {
  const w = resubmitWorld();
  w.who("LEAD", "coordinator", "claude", 3);
  return w;
}

test("c1: a stronger build that fails review waits for the lead, and a lead Run is open", () => {
  const w = withLead();
  escalated(w);
  rebuilt(w, "e");
  review(w, "not_met");
  const t = w.ticket();
  expect([t.state, t.waits, t.escalated]).toEqual(["review", "lead", true]);
  expect(t.note).toContain("Waits for the lead (round 1 of 2)");
  expect(t.note).toContain("review return limit");
  expect(leadRuns(w)).toEqual([{ round: 1, cause: "stronger_failed", state: "open" }]);
  expect(dispatch(w)).toBe(0);
});

test("c2: no stronger agent sends the Ticket to the lead", () => {
  const w = withLead();
  escalated(w);
  const candidate = w.ticket().fix_source_id;
  w.end(w.fix(), w.builder, { kind: "failed", why: noStronger("none is stronger") });
  const t = w.ticket();
  expect([t.state, t.waits, t.candidate_id, t.fix_source_id]).toEqual([
    "review",
    "lead",
    candidate,
    null,
  ]);
  expect(leadRuns(w)).toEqual([{ round: 1, cause: "no_stronger", state: "open" }]);
  // The Run's end and its journal agree.
  const rev = w.sql((c) => c.query<{ rev: number }, []>("SELECT rev FROM work_tickets").get())?.rev;
  expect(rev).toBe(t.rev);
});

test("c2: a review that cannot check the criteria sends the Ticket to the lead", () => {
  const w = withLead();
  w.built();
  review(w, "cannot_check");
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", "lead"]);
  expect(leadRuns(w)).toEqual([{ round: 1, cause: "cannot_check", state: "open" }]);
  expect(dispatch(w)).toBe(0);
});

// One world per test: building a world is the slow part.
test("c3: with no coordinator agent a failed stronger build waits for a person", () => {
  const w = resubmitWorld();
  escalated(w);
  rebuilt(w, "e");
  review(w, "not_met");
  expect([w.ticket().waits, w.ticket().note]).toEqual([
    "person",
    expect.stringContaining("A person accepts it"),
  ]);
});

test("c3: with no coordinator agent a cannot_check review waits for a person", () => {
  const x = resubmitWorld();
  x.built();
  review(x, "cannot_check");
  expect(x.ticket().waits).toBe("person");
});

test("c3: with no coordinator agent and no stronger agent the Ticket waits for a person", () => {
  const y = resubmitWorld();
  escalated(y);
  y.end(y.fix(), y.builder, { kind: "failed", why: noStronger("none is stronger") });
  expect(y.ticket().waits).toBe("person");
  expect(leadRuns(y)).toEqual([]);
});

test("c3: with the lead rounds used the Ticket waits for a person, with a summary of each round", () => {
  const w = withLead();
  w.built();
  w.sql((c) => {
    c.query("UPDATE work_tickets SET lead_rounds=2 WHERE id='T1'").run();
    const add = c.query(
      `INSERT INTO work_lead_runs(id,ticket_id,ticket_rev,round,cause,state,why,created_at,ended_at)
         VALUES (?1,'T1',1,?2,'cannot_check','failed',?3,1,2)`,
    );
    add.run("L1", 1, "the agent's program ended with 2");
    add.run("L2", 2, "no session");
  });
  review(w, "cannot_check");
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", "person"]);
  expect(t.note).toContain("The lead used 2 of 2 rounds");
  expect(t.note).toContain("Round 1: failed");
  expect(t.note).toContain("Round 2: failed");
  // No further lead Run opened.
  expect(leadRuns(w).filter((r) => r.state === "open")).toEqual([]);
});

test("c3: with the rounds used and no coordinator agent the person still gets the round summary", () => {
  const w = resubmitWorld();
  w.built();
  w.sql((c) => {
    c.query("UPDATE work_tickets SET lead_rounds=2 WHERE id='T1'").run();
    const add = c.query(
      `INSERT INTO work_lead_runs(id,ticket_id,ticket_rev,round,cause,state,why,created_at,ended_at)
         VALUES (?1,'T1',1,?2,'cannot_check','failed',?3,1,2)`,
    );
    add.run("L1", 1, "the agent's program ended with 2");
    add.run("L2", 2, "no session");
  });
  review(w, "cannot_check");
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", "person"]);
  expect(t.note).toContain("The lead used 2 of 2 rounds");
  expect(t.note).toContain("Round 1: failed");
  expect(t.note).toContain("Round 2: failed");
});

test("c4: three failed review Runs still wait for a person, even with a lead", () => {
  const w = withLead();
  w.built();
  for (let i = 0; i < 3; i++) {
    const build = w.run(w.ticket().candidate_id ?? "");
    w.end(w.claim("review", w.reviewer, build.id), w.reviewer, {
      kind: "failed",
      why: "the agent's program ended with 2",
    });
  }
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", "person"]);
  expect(t.note).toContain("Three review Runs failed");
  expect(leadRuns(w)).toEqual([]);
});

test("a group does not wait for a person while its Ticket waits for the lead", () => {
  const w = withLead();
  w.sql((c) => {
    c.run(
      `INSERT INTO request_groups(id, seq, code, state, reason, decision_id, created_at, created_by, updated_at)
         VALUES ('G1', 1, 'g1', 'working', 'Same site.', 'D1', 1, 'O', 1)`,
    );
    c.run(
      `INSERT INTO request_group_items(request_id, group_id, position, reason, added_at, added_by)
         VALUES ('R1', 'G1', 1, 'Same site.', 1, 'O')`,
    );
  });
  w.built();
  review(w, "cannot_check");
  expect(w.ticket().waits).toBe("lead");
  sweepEnds(w.db);
  expect(requestGroup(w.db, "g1")?.state).toBe("working");
  // Once the lead hands it to a person, the group waits.
  w.sql((c) => c.query("UPDATE work_tickets SET waits='person' WHERE id='T1'").run());
  sweepEnds(w.db);
  expect(requestGroup(w.db, "g1")?.state).toBe("waiting_for_person");
});
