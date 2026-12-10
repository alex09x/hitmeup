/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fix round that changes no code goes back to Review with the same
// candidate: no new checks, no failed Run, the round already counted.

import { expect, test } from "bun:test";
import { workSetMaxFixRounds } from "../src/project/work-fix-rounds.ts";
import { GREEN, resubmitWorld, sha, type World } from "./resubmit-support.ts";
import { thrown } from "./support.ts";

const unchanged = (head: string) => ({ kind: "unchanged" as const, head_sha: head });

/** A built candidate that a review returned for a fix, and the fix Run that took it. */
function returned(w: World, facts = GREEN) {
  const build = w.built(facts);
  w.reviewed("not_met");
  const fix = w.fix();
  return { build, fix };
}

const openReviews = (w: World) =>
  w.sql(
    (c) =>
      c
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM work_dispatch WHERE ticket_id='T1' AND state='open' AND purpose='review'",
        )
        .get()?.n,
  );

test("an unchanged end sends the same candidate back to Review with no new checks", () => {
  const w = resubmitWorld();
  const { build, fix } = returned(w);
  const before = w.ticket();
  expect([before.state, before.fix_source_id, before.candidate_id]).toEqual([
    "running",
    build.id,
    null,
  ]);
  w.sql((c) => c.query("UPDATE work_tickets SET failed_runs=2 WHERE id='T1'").run());
  w.end(fix, w.builder, unchanged(build.head_sha ?? ""), "k1", "Nothing to change: see the note.");
  const t = w.ticket();
  expect([t.state, t.candidate_id, t.fix_source_id, t.holder]).toEqual([
    "review",
    build.id,
    null,
    null,
  ]);
  expect(t.waits).toBeNull();
  expect(openReviews(w)).toBe(1);
  const run = w.run(fix.id);
  expect(run.state).toBe("done");
  expect(run.candidate_id).toBe(build.id);
  expect([run.head_sha, run.base_sha, run.ref_name]).toEqual([
    build.head_sha,
    build.base_sha,
    build.ref_name,
  ]);
  expect(run.report).toBe("Nothing to change: see the note.");
  // The checks are the candidate's own, as saved: nothing was run.
  expect(run.facts).toBe(build.facts);
  expect(w.run(build.id).facts).toBe(GREEN);
});

test("an unchanged end resets the failed Runs and never leaves the Ticket waiting in Ready", () => {
  const w = resubmitWorld();
  workSetMaxFixRounds(w.db, 4, "O");
  w.built();
  for (const round of [1, 2, 3]) {
    w.reviewed("not_met");
    expect(w.ticket().fix_round).toBe(round);
    const fix = w.fix();
    w.sql((c) => c.query("UPDATE work_tickets SET failed_runs=2 WHERE id='T1'").run());
    w.end(fix, w.builder, unchanged(sha("a")), `k${round}`);
    const t = w.ticket();
    expect([t.state, t.waits, t.failed_runs, t.fix_round]).toEqual(["review", null, 0, round]);
    expect(openReviews(w)).toBe(1);
  }
});

test("the fix round limit still applies to a resubmitted candidate", () => {
  const w = resubmitWorld();
  w.built();
  // One round left of the default two.
  w.sql((c) => c.query("UPDATE work_tickets SET fix_round=1 WHERE id='T1'").run());
  w.reviewed("not_met");
  expect(w.ticket().fix_round).toBe(2);
  w.end(w.fix(), w.builder, unchanged(sha("a")));
  expect(w.ticket().state).toBe("review");
  // The limit is used: a new "not met" sends the Ticket to a stronger agent, not yet to a person.
  w.reviewed("not_met");
  const e = w.ticket();
  expect([e.state, e.waits, e.fix_round, e.escalated]).toEqual(["ready", null, 2, true]);
  w.end(w.fix(), w.builder, unchanged(sha("a")), "k-stronger");
  // The stronger agent's candidate failed review too: a person decides.
  w.reviewed("not_met");
  const t = w.ticket();
  expect([t.state, t.waits, t.fix_round]).toEqual(["review", "person", 2]);
  expect(openReviews(w)).toBe(0);
});

test("a Ticket without a reviewer waits for a person", () => {
  const w = resubmitWorld();
  const { build, fix } = returned(w);
  w.sql((c) => c.query("DELETE FROM functional_roles WHERE role='reviewer'").run());
  w.end(fix, w.builder, unchanged(build.head_sha ?? ""));
  const t = w.ticket();
  expect([t.state, t.waits, t.candidate_id]).toEqual(["review", "person", build.id]);
  expect(openReviews(w)).toBe(0);
});

/** The unchanged end is refused with a rule error, and the Ticket and the Run stay as they were. */
function refused(w: World, fixId: string, head: string) {
  const before = JSON.stringify(w.ticket());
  const fix = w.run(fixId);
  expect(thrown(() => w.end(fix, w.builder, unchanged(head))).detail.kind).toBe("work_rule");
  expect(JSON.stringify(w.ticket())).toBe(before);
  expect(w.run(fixId).state).toBe("claimed");
  expect(w.run(fixId).end_key).toBeNull();
}

test("an unchanged end is refused when the Run is not a fix", () => {
  const w = resubmitWorld();
  const { build } = returned(w);
  // The fix Run goes away; a build Run holds the Ticket instead.
  w.sql((c) => c.query("UPDATE work_runs SET state='retired' WHERE purpose='fix'").run());
  w.sql((c) => c.query("UPDATE work_tickets SET state='ready', holder=NULL WHERE id='T1'").run());
  const run = w.claim("build", w.builder);
  refused(w, run.id, build.head_sha ?? "");
});

test("an unchanged end is refused for another head, or without a fix source", () => {
  const w = resubmitWorld();
  const { build, fix } = returned(w);
  refused(w, fix.id, sha("c"));
  w.sql((c) => c.query("UPDATE work_tickets SET fix_source_id=NULL WHERE id='T1'").run());
  refused(w, fix.id, build.head_sha ?? "");
});

test("an unchanged end is refused when a check failed or was skipped", () => {
  for (const facts of [
    '{"checks":[{"name":"test","exit":1}]}',
    '{"checks":[{"name":"test","exit":0},{"name":"lint","exit":null,"skipped":true}]}',
    '{"checks":[{"name":"test","exit":0,"skipped":true}]}',
    '{"conflicts":[]}',
    "{}",
  ]) {
    const w = resubmitWorld();
    const { build, fix } = returned(w);
    w.sql((c) => c.query("UPDATE work_runs SET facts=?2 WHERE id=?1").run(build.id, facts));
    refused(w, fix.id, build.head_sha ?? "");
  }
});

test("an unchanged end is refused when the criteria or the profile no longer match", () => {
  const w = resubmitWorld();
  const { build, fix } = returned(w);
  w.sql((c) => c.query("UPDATE work_tickets SET criteria_rev=criteria_rev+1 WHERE id='T1'").run());
  refused(w, fix.id, build.head_sha ?? "");
  w.sql((c) => c.query("UPDATE work_tickets SET criteria_rev=criteria_rev-1 WHERE id='T1'").run());
  w.sql((c) => c.query("UPDATE work_tickets SET profile='other' WHERE id='T1'").run());
  refused(w, fix.id, build.head_sha ?? "");
});

test("a repeat of the same unchanged end answers as the first did and changes nothing", () => {
  const w = resubmitWorld();
  const { build, fix } = returned(w);
  const first = w.end(fix, w.builder, unchanged(build.head_sha ?? ""), "k1", "Same code.");
  expect("done" in first).toBe(true);
  const after = JSON.stringify(w.ticket());
  const again = w.end(fix, w.builder, unchanged(build.head_sha ?? ""), "k1", "Same code.");
  expect(again).toEqual({ replayed: { status: 200, response: fix.id } });
  expect(JSON.stringify(w.ticket())).toBe(after);
  // The same key with another input is refused.
  expect(
    thrown(() => w.end(fix, w.builder, unchanged(build.head_sha ?? ""), "k1", "Other.")).detail
      .kind,
  ).toBe("idempotency_key_reused");
  expect(JSON.stringify(w.ticket())).toBe(after);
});
