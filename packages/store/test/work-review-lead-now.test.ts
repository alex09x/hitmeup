/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A review Run whose candidate cannot be found (its result ref is missing, or
// its landed change cannot be identified) sends its Ticket to the lead after
// that one failure, through the same lead-now text a build uses; any other
// review failure is retried as before.

import { expect, test } from "bun:test";
import { leadNow } from "@hitmeup/proto";
import { resubmitWorld, type World } from "./resubmit-support.ts";

const open = (w: World, purpose: string) =>
  w.sql(
    (c) =>
      c
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM work_dispatch WHERE ticket_id='T1' AND state='open' AND purpose=?1",
        )
        .get(purpose)?.n,
  );

const missing = leadNow(
  "the landed change of candidate abc12345 cannot be identified in the group branch hmu/group/g1: no landing range is known.",
);

/** A green candidate in Review and a claimed review Run of it. */
function inReview(w: World) {
  const build = w.built();
  expect(open(w, "review")).toBe(1);
  return w.claim("review", w.reviewer, build.id);
}

test("a review that cannot find its candidate puts the Ticket to waiting for the lead", () => {
  const w = resubmitWorld();
  const run = inReview(w);
  w.end(run, w.reviewer, { kind: "failed", why: missing });
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", "lead"]);
  expect(t.note).toContain("hmu/group/g1");
  expect(t.note).toContain("abc12345");
  expect(JSON.parse(w.run(run.id).outcome ?? "{}")).toEqual({
    ticket_state: "review",
    waits: "lead",
  });
});

test("after one such failure no review Run is offered", () => {
  const w = resubmitWorld();
  w.end(inReview(w), w.reviewer, { kind: "failed", why: missing });
  expect(open(w, "review")).toBe(0);
  expect(open(w, "fix")).toBe(0);
});

test("another review failure is retried: a review Run is offered again", () => {
  const w = resubmitWorld();
  w.end(inReview(w), w.reviewer, { kind: "failed", why: "the reviewer ended with 2" });
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["review", null]);
  expect(t.failed_reviews).toBe(1);
  expect(open(w, "review")).toBe(1);
});
