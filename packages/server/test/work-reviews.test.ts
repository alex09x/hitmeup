/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reviews of candidates (hitmeup-server tests/work_reviews.rs).

import { expect, test } from "bun:test";
import { read } from "@hitmeup/store/src/conn.ts";
import { workTicketById } from "@hitmeup/store/src/project/work.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, go, post, send, thread } from "./board.ts";
import { build, family, finish, reviewer, reviewSetup, verdict } from "./review.ts";
import { allowed, claim, end, ready, runnerDevice, tokenOf } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

const ticket1 = (t: Awaited<ReturnType<typeof team>>) => get(t, t.alex, "/requests/site/tickets/1");

test("machine interruptions retry the same candidate without spending failure limits", async () => {
  const t = await team();
  const [list, builder, reviewer] = await reviewSetup(t);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const interruptions = [
    [builder, "ready", "No build node is available."],
    [builder, "ready", "Agent startup failed."],
    [builder, "ready", "The agent exited before work began."],
  ] as const;
  const interrupt = async (actor: string, attempt: string, state: string, reason: string) => {
    const h = await ok(claim(t, actor, attempt, list));
    const data = { key: attempt, fence: (h.run as Json).fence, infrastructure: reason };
    const ended = await ok(post(t, actor, finish(h), data));
    expect(ended).toMatchObject({ ticket_state: state, waits: null });
    expect(await ok(post(t, actor, finish(h), data))).toEqual(ended);
    const ticket = await ticket1(t);
    expect(ticket).toMatchObject({
      holder: null,
      wait_reason: `Waiting for infrastructure: ${reason}`,
    });
    expect(workTicketById(db, String(ticket.id))).toMatchObject({
      failed_reviews: 0,
      failed_runs: 0,
      escalated: false,
    });
    const counters = read(db, (c) =>
      c
        .query<{ review_returns: number }, [string]>(
          "SELECT review_returns FROM work_tickets WHERE id=?1",
        )
        .get(String(ticket.id)),
    );
    expect(counters?.review_returns).toBe(0);
    expect((await ok(claim(t, actor, `early-${attempt}`, list))).run).toBeNull();
    t.srv.clock.advance(30_000);
    return h;
  };
  for (const [index, [actor, state, reason]] of interruptions.entries())
    await interrupt(actor, `machine-${index}`, state, reason);
  const first = await build(t, builder, list, "build", "built");
  const candidate = (first.run as Json).id;
  for (let i = 0; i < 3; i++) {
    const h = await interrupt(reviewer, `disk-${i}`, "review", "Insufficient disk space (ENOSPC).");
    expect((h.candidate as Json).id).toBe(candidate);
  }
  const h = await ok(claim(t, reviewer, "recovered", list));
  expect((h.candidate as Json).id).toBe(candidate);
  expect((await ticket1(t)).wait_reason).toBeNull();
  expect((await ok(post(t, reviewer, finish(h), verdict(h, "met", "met")))).ticket_state).toBe(
    "accepted",
  );
});

test("a returned candidate is only a fix source", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  const b = await build(t, builder, list, "build", "end");
  const returned = await ok(go(t, t.alex, 1, "ready"));
  expect([returned.fix_round, returned.candidate]).toEqual([1, null]);
  await ok(go(t, t.alex, 1, "running"));
  await ok(go(t, t.alex, 1, "review"));
  await expectError(await go(t, t.alex, 1, "accepted"), 422, "work.move_refused");
  expect((await ok(go(t, t.alex, 1, "ready"))).fix_round).toBe(2);
  const fix = await ok(claim(t, builder, "fix", list));
  expect((fix.previous as Json).run).toBe((b.run as Json).id);
});

test("a policy refusal is visible once and a compatible reviewer can still claim", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const pilot = await reviewer(t, "pilot", 3, "first");
  await build(t, builder, list, "build", "end");
  expect((await ok(claim(t, pilot, "pilot", list))).run).toBeNull();
  let firstRev: unknown = null;
  for (const k of ["bad1", "bad2"]) {
    expect((await ok(claim(t, rev, k, []))).run).toBeNull();
    const tk = await ticket1(t);
    expect(tk.waits).toBe("no_runner");
    firstRev ??= tk.rev;
    expect(tk.rev).toBe(firstRev);
    const notes = await thread(t, t.alex, tk.thread_id);
    expect(notes.filter((n) => n.includes("No Runner may take this review")).length).toBe(1);
  }
  const h = await ok(claim(t, rev, "good", list));
  expect([(h.run as Json).purpose, (h.ticket as Json).waits]).toEqual(["review", null]);
});

test("a plain reviewer of another family can review the candidate", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const d = await runnerDevice(t, "builder", 1);
  await family(t, "builder", d.device_id, "first");
  const builder = await tokenOf(t, d);
  const pilot = await reviewer(t, "pilot", 2, "second");
  await build(t, builder, list, "build", "end");
  const reviewed = await ok(claim(t, pilot, "pilot", list));
  expect((reviewed.run as Json).purpose).toBe("review");
  expect((reviewed.run as Json).mode).toBeUndefined();
});

test("the run end accepts a valid verdict bigger than the ordinary envelope", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const tk = await ticket1(t);
  const criteria = Array(20).fill("It meets this criterion");
  await ok(send(t, "PATCH", t.alex, "/requests/site/tickets/1", { if_rev: tk.rev, criteria }));
  await build(t, builder, list, "build", "end");
  const h = await ok(claim(t, rev, "review", list));
  const long = "🧪".repeat(500);
  const body = verdict(h, "large", "cannot_check");
  const v = (body.review as Json).verdict as Json;
  v.criteria = Array.from({ length: 20 }, (_, i) => ({
    id: `c${i + 1}`,
    outcome: "cannot_check",
    reason: long,
  }));
  v.findings = Array(20).fill({
    path: "index.html",
    line: 1,
    text: long,
    severity: "minor",
    blocking: false,
  });
  expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeGreaterThan(65_536);
  expect((await ok(post(t, rev, finish(h), body))).waits).toBe("person");
});

test("an independent review returns the exact candidate and a later review accepts it", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const same = await reviewer(t, "same", 3, "first");
  const first = await build(t, builder, list, "b1", "e1");
  let tk = await ticket1(t);
  expect([tk.state, tk.waits]).toEqual(["review", null]);
  expect((await get(t, t.alex, "/waiting")).items).toEqual([]);
  for (const actor of [same, builder])
    expect((await ok(claim(t, actor, "cannot", list))).run).toBeNull();
  const asked = await ok(claim(t, rev, "r1", list));
  expect((asked.candidate as Json).id).toBe((first.run as Json).id);
  expect((asked.run as Json).family).toBe("second");
  tk = await ticket1(t);
  expect([tk.holder, tk.waits]).toEqual(["reviewer", null]);
  const words = verdict(asked, "v1", "not_met");
  await expectError(await post(t, builder, finish(asked), words), 404, "address.not_found");
  const wrong = structuredClone(words);
  (wrong.review as Json).head_sha = "c".repeat(40);
  await expectError(await post(t, rev, finish(asked), wrong), 410, "work.run_gone");
  const ended = await ok(post(t, rev, finish(asked), words));
  expect(ended.ticket_state).toBe("ready");
  expect(await ok(post(t, rev, finish(asked), words))).toEqual(ended);
  const fix = await build(t, builder, list, "b2", "e2");
  expect((fix.run as Json).purpose).toBe("fix");
  expect((fix.previous as Json).run).toBe((first.run as Json).id);
  expect((fix.ticket as Json).fix_round).toBe(1);
  expect((((fix.feedback as Json).criteria as Json[])[0] as Json).outcome).toBe("not_met");
  const review = await ok(claim(t, rev, "r2", list));
  const done = await ok(post(t, rev, finish(review), verdict(review, "v2", "met")));
  expect(done.ticket_state).toBe("accepted");
  tk = await ticket1(t);
  expect(tk.accepted_candidate).toBe((fix.run as Json).id);
  expect((tk.runs as Json[]).length).toBe(4);
});

for (const state of ["accepted", "ready"]) {
  test(`a person can move a candidate to ${state} while an independent review runs`, async () => {
    const t = await team();
    const [list, builder, rev] = await reviewSetup(t);
    const candidate = await build(t, builder, list, "b", "e");
    const h = await ok(claim(t, rev, "r", list));
    const moved = await ok(go(t, t.alex, 1, state));
    expect(moved.state).toBe(state);
    if (state === "accepted") expect(moved.accepted_candidate).toBe((candidate.run as Json).id);
    await expectError(await post(t, rev, finish(h), verdict(h, "v", "met")), 410, "work.run_gone");
    await expectError(await end(t, rev, h.run as Json, "wrong-kind", 0), 422, "work.move_refused");
    const run = await get(t, t.alex, `/runs/${String((h.run as Json).id)}`);
    expect([run.head_sha, run.facts]).toEqual([null, null]);
    expect((await ticket1(t)).state).toBe(state);
  });
}

test("failed review attempts have their own retry ceiling", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const built = await build(t, builder, list, "b", "e");
  for (const n of [1, 2, 3]) {
    const h = await ok(claim(t, rev, `r${n}`, list));
    const failed = {
      fence: (h.run as Json).fence,
      key: `end${n}`,
      failed: "The verdict was unreadable",
    };
    expect((await ok(post(t, rev, finish(h), failed))).ticket_state).toBe("review");
    const tk = await ticket1(t);
    expect([tk.failed_reviews, tk.fix_round, tk.waits]).toEqual([n, 0, n === 3 ? "person" : null]);
  }
  expect((await ok(claim(t, rev, "fourth", list))).run).toBeNull();
  const before = await ticket1(t);
  const requests = await Promise.all([
    post(t, t.alex, "/requests/site/tickets/1/review-again", { if_rev: before.rev }),
    post(t, t.alex, "/requests/site/tickets/1/review-again", { if_rev: before.rev }),
  ]);
  expect(requests.filter((r) => r.ok)).toHaveLength(1);
  const after = await ticket1(t);
  expect(after.state).toBe("review");
  expect(after.candidate).toEqual(before.candidate);
  const fresh = await ok(claim(t, rev, "fresh", list));
  expect((fresh.candidate as Json).id).toBe((built.run as Json).id);
  expect((await ok(claim(t, rev, "no-second-review", list))).run).toBeNull();
  expect((await ok(claim(t, builder, "no-build", list))).run).toBeNull();
});

test("an uncheckable criterion waits for someone and an edit retires its review", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "b1", "e1");
  let h = await ok(claim(t, rev, "r1", list));
  const done = await ok(post(t, rev, finish(h), verdict(h, "v", "cannot_check")));
  expect([done.ticket_state, done.waits]).toEqual(["review", "person"]);
  await ok(go(t, t.alex, 1, "ready"));
  await build(t, builder, list, "b2", "e2");
  h = await ok(claim(t, rev, "r2", list));
  const tk = await ticket1(t);
  const v = await ok(
    send(t, "PATCH", t.alex, "/requests/site/tickets/1", {
      if_rev: tk.rev,
      criteria: ["a new criterion"],
    }),
  );
  expect([v.state, v.waits, v.candidate]).toEqual(["review", "person", null]);
  await expectError(await post(t, rev, finish(h), verdict(h, "late", "met")), 410, "work.run_gone");
});
