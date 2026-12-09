/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fix round that changes no code ends "unchanged" and the same candidate
// goes back to Review with the new report (the Run end route and the
// hand-off of the next review).

import { expect, test } from "bun:test";
import { get, post, thread } from "./board.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const HEAD = "b".repeat(40);
const REPORT = "The page already has the heading; nothing to change.";

const unchanged = (h: Json, k: string, head = HEAD): Json => ({
  fence: (h.run as Json).fence,
  key: k,
  unchanged: { head_sha: head },
  report: REPORT,
});

/** A build the reviewer does not meet, then a claimed fix Run: [build, review hand-off, fix]. */
async function returned(t: Team) {
  const [list, builder, rev] = await reviewSetup(t);
  const built = await build(t, builder, list, "build", "end");
  const first = await ok(claim(t, rev, "r0", list));
  await ok(post(t, rev, finish(first), verdict(first, "v0", "not_met")));
  const fix = await ok(claim(t, builder, "fix", list));
  expect((fix.run as Json).purpose).toBe("fix");
  return { list, builder, rev, built, first, fix };
}

test("an unchanged end sends the same candidate back to Review", async () => {
  const t = await team();
  const { list, builder, rev, built, first, fix } = await returned(t);
  const ended = await ok(post(t, builder, finish(fix), unchanged(fix, "fix-end")));
  expect(ended.ticket_state).toBe("review");
  expect((ended.run as Json).state).toBe("done");
  // The Run keeps the candidate's own facts, not new ones.
  const tk = await get(t, t.alex, "/requests/site/tickets/1");
  const old = (tk.runs as Json[]).find((r) => r.id === (built.run as Json).id) as Json;
  expect((ended.run as Json).facts).toEqual(old.facts);
  expect((ended.run as Json).head_sha).toBe(HEAD);
  expect(tk.candidate).toBe((built.run as Json).id);
  const lines = await thread(t, t.alex, tk.thread_id);
  expect(
    lines.some((l) => l.includes("Running → Review.") && l.includes("code unchanged at")),
  ).toBe(true);
  expect(lines.some((l) => l.includes(REPORT))).toBe(true);
  // No check Run came of it: the Ticket's Runs are the build, the review and the fix.
  expect((tk.runs as Json[]).map((r) => r.purpose).sort()).toEqual(["build", "fix", "review"]);
  // The next review gets the same candidate, its checks and the new report.
  const next = await ok(claim(t, rev, "r1", list));
  const was = first.candidate as Json;
  const cand = next.candidate as Json;
  expect([cand.id, cand.head_sha]).toEqual([was.id, was.head_sha]);
  expect(cand.checks).toEqual(was.checks);
  expect(cand.fix_report).toEqual({ run: (fix.run as Json).id, report: REPORT });
  // A candidate never resubmitted has no such field.
  expect("fix_report" in was).toBe(false);
});

test("an unchanged end gives one thing only, and only a fix Run may give it", async () => {
  const t = await team();
  const { list, builder, rev, fix } = await returned(t);
  for (const other of [{ failed: "no" }, { review: {} }, { ask: {} }]) {
    const both = { ...unchanged(fix, "both"), ...other };
    await expectError(await post(t, builder, finish(fix), both), 400, "request.invalid");
  }
  await expectError(
    await post(t, builder, finish(fix), unchanged(fix, "short", "abc")),
    400,
    "request.invalid",
  );
  // A fix whose head is not the candidate's is refused as a rule error.
  const wrong = await post(t, builder, finish(fix), unchanged(fix, "wrong", "c".repeat(40)));
  expect(wrong.ok).toBe(false);
  await ok(post(t, builder, finish(fix), unchanged(fix, "fix-end")));
  const review = await ok(claim(t, rev, "r1", list));
  expect((await post(t, rev, finish(review), unchanged(review, "rev-end"))).ok).toBe(false);
});

test("a build cannot end unchanged", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  const b = await ok(claim(t, builder, "build", list));
  expect((await post(t, builder, finish(b), unchanged(b, "b-end"))).ok).toBe(false);
});
