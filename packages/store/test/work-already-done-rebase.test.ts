/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A review of an already-done candidate that checked a newer main head ends
// with base = head = that head: the candidate moves there in the same
// transaction (same Run, same evidence) and the verdict settles at it. Any
// other differing end stays refused and changes nothing.

import { expect, test } from "bun:test";
import { previousReview } from "../src/project/review-context.ts";
import {
  claimedDone,
  EVIDENCE,
  MAIN,
  openIntents,
  reviewRun,
  settleAt,
} from "./already-done-support.ts";
import { resubmitWorld, sha, type World } from "./resubmit-support.ts";
import { thrown } from "./support.ts";

const NEWER = sha("d");

/** The Ticket and its candidate as they are: a refused end must leave both. */
const snapshot = (w: World) => {
  const t = w.ticket();
  return { t, candidate: w.run(t.candidate_id ?? "") };
};

test("met at a newer main head moves the already-done candidate there and accepts it", () => {
  const w = resubmitWorld();
  const build = claimedDone(w);
  const review = reviewRun(w);
  settleAt(w, review, "met", NEWER);
  const t = w.ticket();
  expect([t.state, t.candidate_id, t.accepted_candidate_id]).toEqual([
    "accepted",
    build.id,
    build.id,
  ]);
  const moved = w.run(build.id);
  expect([moved.base_sha, moved.head_sha, moved.ref_name, moved.already_done]).toEqual([
    NEWER,
    NEWER,
    null,
    1,
  ]);
  expect(moved.evidence).toBe(EVIDENCE.trim());
  const r = w.run(review.id);
  expect([r.state, r.candidate_id]).toEqual(["done", build.id]);
});

test("not_met at a newer main head returns the Ticket to a plain build", () => {
  const w = resubmitWorld();
  const build = claimedDone(w);
  settleAt(w, reviewRun(w), "not_met", NEWER);
  const t = w.ticket();
  expect([t.state, t.purpose, t.fix_source_id, t.candidate_id]).toEqual([
    "ready",
    "build",
    null,
    null,
  ]);
  expect(w.run(build.id).head_sha).toBe(NEWER);
  expect(openIntents(w)).toEqual(["build"]);
});

test("an ordinary candidate keeps the strict check: a newer head is refused", () => {
  const w = resubmitWorld();
  w.built();
  const review = reviewRun(w);
  const before = snapshot(w);
  expect(thrown(() => settleAt(w, review, "met", NEWER)).kind).toBe("run_gone");
  expect(snapshot(w)).toEqual(before);
  expect(w.run(review.id).state).toBe("claimed");
});

test("a rebase end needs base equal to head", () => {
  const w = resubmitWorld();
  claimedDone(w);
  const review = reviewRun(w);
  const before = snapshot(w);
  const end = {
    kind: "review" as const,
    candidate: before.t.candidate_id ?? "",
    base_sha: NEWER,
    head_sha: sha("e"),
    verdict: "{}",
    outcome: "met" as const,
  };
  expect(thrown(() => w.end(review, w.reviewer, end)).kind).toBe("run_gone");
  // The candidate's own head as head, with another base: refused as well.
  const half = { ...end, base_sha: NEWER, head_sha: MAIN };
  expect(thrown(() => w.end(review, w.reviewer, half, "k2")).kind).toBe("run_gone");
  expect(snapshot(w)).toEqual(before);
});

test("a rebase end from a Run opened at an older Ticket revision is refused", () => {
  const w = resubmitWorld();
  claimedDone(w);
  const review = reviewRun(w);
  w.sql((c) => c.query("UPDATE work_tickets SET rev=rev+1 WHERE id='T1'").run());
  const before = snapshot(w);
  expect(thrown(() => settleAt(w, review, "met", NEWER)).kind).toBe("run_gone");
  expect(snapshot(w)).toEqual(before);
});

test("a rebase end for a replaced candidate is refused", () => {
  const w = resubmitWorld();
  const first = claimedDone(w);
  settleAt(w, reviewRun(w), "not_met");
  const second = claimedDone(w, sha("f"));
  // A review Run that still holds the first claim, ending on the current candidate.
  const stale = w.claim("review", w.reviewer, first.id);
  const before = snapshot(w);
  expect(before.candidate.id).toBe(second.id);
  expect(thrown(() => settleAt(w, stale, "met", NEWER)).kind).toBe("run_gone");
  expect(snapshot(w)).toEqual(before);
  expect([w.run(first.id).head_sha, w.run(second.id).head_sha]).toEqual([MAIN, sha("f")]);
});

test("each review of an already-done claim keeps the head it checked, after a later rebase too", () => {
  const w = resubmitWorld();
  const build = claimedDone(w);
  const review = reviewRun(w);
  settleAt(w, review, "met", NEWER);
  const checked = (id: string) =>
    w.sql(
      (c) =>
        c
          .query<{ s: string | null }, [string]>(
            "SELECT checked_sha AS s FROM work_runs WHERE id=?1",
          )
          .get(id)?.s,
    );
  expect(checked(review.id)).toBe(NEWER);
  // A later review rebases the same candidate further: the earlier verdict stays at NEWER.
  const LATER = sha("e");
  w.sql((c) =>
    c.query("UPDATE work_runs SET base_sha=?2, head_sha=?2 WHERE id=?1").run(build.id, LATER),
  );
  const next = { ...w.run(review.id), fence: review.fence + 1, purpose: "review" };
  expect(previousReview(w.db, next)).toMatchObject({ head_sha: NEWER, verdict: expect.anything() });
});
