/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Escalation after repeated failed reviews: the failed review that uses the
// last fix round hands the Ticket to the lead. Older escalated builds may
// still finish, and groups wait while their Tickets need a decision.

import { expect, test } from "bun:test";
import { noStronger } from "@hitmeup/proto";
import { requestGroup } from "../src/project/request-groups.ts";
import { sweepEnds } from "../src/project/request-groups-end.ts";
import { previousReview } from "../src/project/review-context.ts";
import { workReviewVerdicts } from "../src/project/work-escalation.ts";
import { workOpenCriteria, workSetMaxFixRounds } from "../src/project/work-fix-rounds.ts";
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

/** A Ticket whose reviews failed `n` times in a row (the project's default is three before escalation). */
function failed(w: World, n: number) {
  w.built();
  w.reviewed("not_met");
  for (let i = 1; i < n; i++) {
    rebuilt(w, "abcdef"[i] ?? "f");
    w.reviewed("not_met");
  }
}

const dispatch = (w: World) =>
  w.sql((c) =>
    c
      .query<{ purpose: string }, []>(
        "SELECT purpose FROM work_dispatch WHERE ticket_id='T1' AND state='open'",
      )
      .all()
      .map((r) => r.purpose),
  );

test("the failed reviews before the limit are fixes by the same builders, not escalations", () => {
  const w = resubmitWorld();
  failed(w, 2);
  const t = w.ticket();
  expect([t.state, t.fix_round, t.escalated]).toEqual(["ready", 2, false]);
});

test("the configured limit pauses automatic review and hands all verdicts to the lead", () => {
  const w = resubmitWorld();
  w.who("LEAD", "coordinator", "claude", 3);
  workSetMaxFixRounds(w.db, 1, "O");
  w.built();
  // A fix round opened outside review must leave the automatic return budget intact.
  w.sql((c) => c.run("UPDATE work_tickets SET fix_round=1 WHERE id='T1'"));
  w.reviewed("not_met");
  expect(dispatch(w)).toEqual(["fix"]);
  rebuilt(w, "b");
  w.reviewed("not_met");
  const t = w.ticket();
  expect([t.state, t.waits, t.fix_round]).toEqual(["review", "lead", 1]);
  expect(t.note).toContain("review return limit");
  expect(dispatch(w)).toEqual([]);
  expect(t.candidate_id).not.toBeNull();
  expect(workReviewVerdicts(w.db, "T1").map((r) => r.verdict)).toEqual([
    "Not enough.",
    "Not enough.",
  ]);
});

/** Old databases can already have an escalated fix in flight. */
function legacyFix(w: World) {
  w.sql((c) =>
    c.run(
      "INSERT INTO settings(key,value,updated_at,updated_by) VALUES ('max_review_rounds','10',1,'O')",
    ),
  );
  failed(w, 2);
  rebuilt(w, "c");
  w.sql((c) =>
    c.run(
      "UPDATE work_tickets SET state='ready', waits=NULL, escalated=1, fix_source_id=candidate_id, candidate_id=NULL WHERE id='T1'",
    ),
  );
}

test("a stronger build that fails review waits for a person with the reason and the open criteria", () => {
  const w = resubmitWorld();
  legacyFix(w);
  rebuilt(w, "e");
  const verdict = JSON.stringify({
    criteria: [
      { id: "c1", outcome: "met", reason: null },
      { id: "c2", outcome: "not_met", reason: "still wrong" },
    ],
  });
  const build = w.run(w.ticket().candidate_id ?? "");
  const review = w.claim("review", w.reviewer, build.id);
  w.end(review, w.reviewer, {
    kind: "review",
    candidate: build.id,
    base_sha: build.base_sha ?? "",
    head_sha: build.head_sha ?? "",
    verdict,
    outcome: "not_met",
  });
  const t = w.ticket();
  expect([t.state, t.waits, t.escalated]).toEqual(["review", "person", true]);
  expect(t.note).toContain("stronger agent's build also failed review");
  expect(dispatch(w)).toEqual([]);
  expect(t.candidate_id).toBe(build.id);
  expect(workOpenCriteria(w.db, t)).toEqual([
    { id: "c2", outcome: "not_met", reason: "still wrong" },
  ]);
});

test("a stronger build that finds no stronger agent sends the Ticket straight to a person", () => {
  const w = resubmitWorld();
  legacyFix(w);
  const candidate = w.ticket().fix_source_id;
  const fix = w.fix();
  w.end(fix, w.builder, {
    kind: "failed",
    why: noStronger("no agent of this machine's catalog is stronger than the one that failed"),
  });
  const t = w.ticket();
  expect([t.state, t.waits, t.candidate_id, t.fix_source_id]).toEqual([
    "review",
    "person",
    candidate,
    null,
  ]);
  expect(t.note).toContain("No stronger agent is available");
  expect(t.note).toContain("is stronger than the one that failed");
  expect(dispatch(w)).toEqual([]);
  expect(w.run(fix.id).state).toBe("failed");
});

test("a failed build that is not escalated does not take the straight way to a person", () => {
  const w = resubmitWorld();
  failed(w, 1);
  w.end(w.fix(), w.builder, { kind: "failed", why: noStronger("none") });
  const t = w.ticket();
  expect([t.state, t.waits, t.failed_runs]).toEqual(["ready", null, 1]);
});

test("a review that passes starts the count of failed reviews again", () => {
  const w = resubmitWorld();
  failed(w, 1);
  rebuilt(w, "e");
  w.reviewed("met");
  const t = w.ticket();
  expect([t.state, t.fix_round, t.escalated]).toEqual(["accepted", 0, false]);
});

test("a revision with resolved findings is accepted and its minor observation opens one follow-up", () => {
  const w = resubmitWorld();
  const before = w.built();
  const finish = (
    build: ReturnType<typeof w.built>,
    verdict: object,
    outcome: "met" | "not_met",
  ) => ({
    kind: "review" as const,
    candidate: build.id,
    base_sha: build.base_sha ?? "",
    head_sha: build.head_sha ?? "",
    verdict: JSON.stringify(verdict),
    outcome,
  });
  const findings = [
    { path: "main.ts", line: 2, text: "Heading is absent", kind: "contract", severity: "critical" },
  ];
  w.end(
    w.claim("review", w.reviewer, before.id),
    w.reviewer,
    finish(before, { criteria: [], findings }, "not_met"),
  );
  rebuilt(w, "e");
  const after = w.run(w.ticket().candidate_id ?? "");
  const run = w.claim("review", w.reviewer, after.id);
  expect(previousReview(w.db, run)).toMatchObject({
    head_sha: before.head_sha,
    same_criteria: true,
    verdict: { findings },
  });
  const end = finish(
    after,
    {
      criteria: [],
      findings: [],
      observations: [
        {
          path: "main.ts",
          line: 8,
          text: "Consider a more descriptive local name",
          severity: "minor",
        },
      ],
    },
    "met",
  );
  w.end(run, w.reviewer, end);
  w.end(run, w.reviewer, end);
  expect(w.ticket().state).toBe("accepted");
  const followups = w.sql((c) =>
    c
      .query<{ request_id: string; state: string; text: string }, []>(
        "SELECT request_id, state, text FROM work_tickets WHERE id<>'T1'",
      )
      .all(),
  );
  expect(followups).toEqual([
    {
      request_id: "R1",
      // The source Ticket is accepted but has not landed, so the follow-up waits in Backlog.
      state: "backlog",
      text: "Review of R-1#1\n\nmain.ts:8 Consider a more descriptive local name",
    },
  ]);
});

/** Group `g1` in work with Request `R1`, and a second group that waits for another cause. */
function group(w: World) {
  w.sql((c) => {
    c.run(
      `INSERT INTO request_groups(id, seq, code, state, reason, decision_id, created_at, created_by, updated_at)
         VALUES ('G1', 1, 'g1', 'working', 'Same site.', 'D1', 1, 'O', 1),
                ('G2', 2, 'g2', 'waiting_for_person', 'Other.', 'D1', 1, 'O', 1)`,
    );
    c.run(
      `INSERT INTO request_group_items(request_id, group_id, position, reason, added_at, added_by)
         VALUES ('R1', 'G1', 1, 'Same site.', 1, 'O')`,
    );
  });
}

test("a group waits while a Ticket of it waits for a person, and goes on when none does", () => {
  const w = resubmitWorld();
  w.sql((c) =>
    c.run(
      "INSERT INTO settings(key,value,updated_at,updated_by) VALUES ('max_review_rounds','10',1,'O')",
    ),
  );
  group(w);
  failed(w, 3);
  expect(sweepEnds(w.db)).toBeGreaterThan(0);
  const waiting = requestGroup(w.db, "g1");
  expect(waiting?.state).toBe("waiting_for_person");
  expect(waiting?.wait_reason).toContain("R-1#1");
  expect(waiting?.wait_reason).toContain("review return limit");
  // Nothing changes while the Ticket waits.
  const rev = waiting?.rev;
  sweepEnds(w.db);
  expect(requestGroup(w.db, "g1")?.rev).toBe(rev ?? -1);
  // The person decides; the group goes on.
  w.sql((c) => c.query("UPDATE work_tickets SET waits=NULL WHERE id='T1'").run());
  sweepEnds(w.db);
  const again = requestGroup(w.db, "g1");
  expect([again?.state, again?.wait_reason]).toEqual(["working", null]);
  // A group that waits for another cause is left alone.
  expect(requestGroup(w.db, "g2")?.state).toBe("waiting_for_person");
});
