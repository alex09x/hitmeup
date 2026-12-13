/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A review with a criterion not met and another that cannot be checked ends as
// not_met: the Ticket goes back to Ready with the unchecked criteria in the
// note, the count of failed reviews grows and escalates. A review with only
// cannot-check criteria still waits for a person.

import { expect, test } from "bun:test";
import { BASE, GREEN, resubmitWorld, sha, type World } from "./resubmit-support.ts";

const MIXED = JSON.stringify({
  criteria: [
    { id: "c1", outcome: "met", reason: null },
    { id: "c2", outcome: "not_met", reason: "wrong" },
    { id: "c3", outcome: "cannot_check", reason: "needs a live server" },
  ],
  findings: [],
});

const UNSURE = JSON.stringify({
  criteria: [
    { id: "c1", outcome: "met", reason: null },
    { id: "c3", outcome: "cannot_check", reason: "needs a live server" },
  ],
  findings: [],
});

/** A review on the Ticket's candidate with `verdict` and `outcome`. */
function review(w: World, verdict: string, outcome: "not_met" | "cannot_check") {
  const build = w.run(w.ticket().candidate_id ?? "");
  const run = w.claim("review", w.reviewer, build.id);
  w.end(run, w.reviewer, {
    kind: "review",
    candidate: build.id,
    base_sha: build.base_sha ?? "",
    head_sha: build.head_sha ?? "",
    verdict,
    outcome,
  });
}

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

test("a mixed review goes to Ready as a fix with the cannot-check criteria in the note", () => {
  const w = resubmitWorld();
  w.built();
  review(w, MIXED, "not_met");
  const t = w.ticket();
  expect([t.state, t.waits, t.purpose, t.fix_round, t.escalated]).toEqual([
    "ready",
    null,
    "fix",
    1,
    false,
  ]);
  expect(t.note).toContain("Ready for another fix.");
  expect(t.note).toContain("c3: needs a live server");
  expect(t.note).not.toContain("c1");
});

test("the Nth failed mixed review escalates and keeps the note", () => {
  const w = resubmitWorld();
  // Exercise the return policy before the independent cumulative review cap.
  w.sql((c) =>
    c.run(
      "INSERT INTO settings(key,value,updated_at,updated_by) VALUES ('max_review_rounds','5',1,'O')",
    ),
  );
  w.built();
  review(w, MIXED, "not_met");
  rebuilt(w, "b");
  review(w, MIXED, "not_met");
  rebuilt(w, "c");
  review(w, MIXED, "not_met");
  const t = w.ticket();
  expect([t.state, t.waits, t.fix_round, t.escalated]).toEqual(["review", "person", 2, false]);
  expect(t.note).toContain("review return limit");
  expect(t.note).toContain("c3: needs a live server");
});

test("a review with only cannot-check criteria waits for a person", () => {
  const w = resubmitWorld();
  w.built();
  review(w, UNSURE, "cannot_check");
  const t = w.ticket();
  expect([t.state, t.waits, t.fix_round]).toEqual(["review", "person", 0]);
  expect(t.note).not.toContain("Could not be checked");
});
