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
// last fix round sends the Ticket to a stronger agent (with the review
// comments), a second failed review gives it to a person, no stronger agent
// gives it to a person at once, a review that passes starts the count again,
// and the group of the Ticket waits while the Ticket does.

import { expect, test } from "bun:test";
import { noStronger } from "@hitmeup/proto";
import { requestGroup } from "../src/project/request-groups.ts";
import { sweepEnds } from "../src/project/request-groups-end.ts";
import { workReviewVerdicts } from "../src/project/work-escalation.ts";
import { workOpenCriteria } from "../src/project/work-fix-rounds.ts";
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

test("the review that uses the last fix round sends the Ticket to a stronger agent", () => {
  const w = resubmitWorld();
  failed(w, 3);
  const t = w.ticket();
  expect([t.state, t.waits, t.fix_round, t.escalated]).toEqual(["ready", null, 2, true]);
  expect(t.note).toContain("stronger agent");
  expect(dispatch(w)).toEqual(["fix"]);
  expect(t.fix_source_id).not.toBeNull();
  // The stronger build reads every earlier review comment.
  expect(workReviewVerdicts(w.db, "T1")).toHaveLength(3);
});

test("a stronger build that fails review waits for a person with the reason and the open criteria", () => {
  const w = resubmitWorld();
  failed(w, 3);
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
  failed(w, 3);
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
  failed(w, 3);
  rebuilt(w, "e");
  w.reviewed("met");
  const t = w.ticket();
  expect([t.state, t.fix_round, t.escalated]).toEqual(["accepted", 0, false]);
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
  group(w);
  failed(w, 3);
  sweepEnds(w.db);
  expect(requestGroup(w.db, "g1")?.state).toBe("working");
  w.end(w.fix(), w.builder, { kind: "failed", why: noStronger("none is stronger") });
  expect(sweepEnds(w.db)).toBeGreaterThan(0);
  const waiting = requestGroup(w.db, "g1");
  expect(waiting?.state).toBe("waiting_for_person");
  expect(waiting?.wait_reason).toContain("R-1#1");
  expect(waiting?.wait_reason).toContain("No stronger agent is available");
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
