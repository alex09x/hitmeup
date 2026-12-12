/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An accepted already-done candidate is closed by the Queue alone: a confirm
// naming the candidate's own head makes the Ticket Done with no commit; when
// main moved, the Ticket goes back to Review with a fresh review that counts
// against nothing, and the review settles at the newer head.

import { expect, test } from "bun:test";
import { read, write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post, thread } from "./board.ts";
import { intent, queueDevice, step, take } from "./queue.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const MAIN = "c".repeat(40);
const NEWER = "d".repeat(40);
const EVIDENCE = "index.html:1 already has the heading; test/page.test.ts checks it.";

const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");
const db = (t: Team) => getProjectDb(t.srv.state.projects, t.pid);
const counts = (t: Team) =>
  read(db(t), (c) =>
    c
      .query<{ rev: number; failed_reviews: number; review_returns: number }, []>(
        "SELECT rev, failed_reviews, review_returns FROM work_tickets WHERE n=1",
      )
      .get(),
  );

/** site#1 ended already done at `MAIN` by the builder: its end's answer. */
async function claimedDone(t: Team, builder: string, list: unknown): Promise<Json> {
  const h = await ok(claim(t, builder, "build", list));
  const body = {
    fence: (h.run as Json).fence,
    key: "build-end",
    already_done: { head_sha: MAIN, evidence: EVIDENCE },
  };
  return ok(post(t, builder, finish(h), body));
}

/** The reviewer's review of site#1, met at base = head = `at` (the candidate's head by default). */
async function met(t: Team, rev: string, list: unknown, k: string, at?: string): Promise<Json> {
  const h = await ok(claim(t, rev, k, list));
  const v = verdict(h, `${k}-end`, "met");
  if (at !== undefined) Object.assign(v.review as Json, { base_sha: at, head_sha: at });
  const out = await ok(post(t, rev, finish(h), v));
  expect(out.ticket_state).toBe("accepted");
  return h;
}

/** site#1 already done, accepted by its review: the reviewer and its list. */
async function acceptedDone(t: Team): Promise<[unknown, string]> {
  const [list, builder, rev] = await reviewSetup(t);
  const ended = await claimedDone(t, builder, list);
  expect([ended.ticket_state, ended.waits]).toEqual(["review", null]);
  const h = await met(t, rev, list, "review");
  const c = h.candidate as Json;
  expect([c.ref, c.base_sha, c.head_sha]).toEqual([null, MAIN, MAIN]);
  expect(c.already_done).toEqual({ head_sha: MAIN, evidence: EVIDENCE });
  // Met is not Done.
  expect((await ticket1(t)).state).toBe("accepted");
  return [list, rev];
}

test("a confirm at the candidate's head closes the Ticket and its Request with no commit", async () => {
  const t = await team();
  await acceptedDone(t);
  const lander = await queueDevice(t, "lander", 5);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  const source = q.source as Json;
  expect([source.base, source.head, source.ref]).toEqual([MAIN, MAIN, null]);
  expect(source.already_done).toEqual({ evidence: EVIDENCE });
  const v = await ok(step(t, lander, q, "confirm", { action: "confirm", head_sha: MAIN }));
  expect([v.state, v.phase]).toEqual(["done", "done"]);
  const done = await ticket1(t);
  expect(done.state).toBe("done");
  expect((await get(t, t.alex, "/requests/site")).state).toBe("done");
  const words = await thread(t, t.alex, done.thread_id);
  expect(words.some((l) => l.includes("already done on main"))).toBe(true);
  expect(words.some((l) => l.includes("No commit."))).toBe(true);
});

test("a confirm with another head, at another revision or after the Ticket left is refused", async () => {
  const t = await team();
  await acceptedDone(t);
  const lander = await queueDevice(t, "lander", 5);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  const before = await ticket1(t);
  const confirm = (k: string, head: string) =>
    step(t, lander, q, k, { action: "confirm", head_sha: head });
  // The confirm names its head as head_sha; a body without it does not parse.
  await expectError(
    await step(t, lander, q, "bare", { action: "confirm", head: MAIN }),
    400,
    "request.invalid",
  );
  expect(await ticket1(t)).toEqual(before);
  await expectError(await confirm("other", NEWER), 422, "work.move_refused");
  expect(await ticket1(t)).toEqual(before);
  // Another Ticket revision than the Queue took.
  write(db(t), (c) => c.run("UPDATE work_tickets SET rev=rev+1 WHERE n=1"));
  await expectError(await confirm("rev", MAIN), 410, "work.run_gone");
  write(db(t), (c) => c.run("UPDATE work_tickets SET rev=rev-1 WHERE n=1"));
  // Not accepted any more: main moved and the Ticket is back in Review.
  await ok(step(t, lander, q, "moved", { action: "main_moved", base: NEWER }));
  const back = await ticket1(t);
  expect(back.state).toBe("review");
  await expectError(await confirm("late", MAIN), 410, "work.run_gone");
  expect(await ticket1(t)).toEqual(back);
});

test("an ordinary candidate is never confirmed without a landing", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  await met(t, rev, list, "review");
  const lander = await queueDevice(t, "lander", 5);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  const head = (q.source as Json).head as string;
  const before = await ticket1(t);
  await expectError(
    await step(t, lander, q, "confirm", { action: "confirm", head_sha: head }),
    422,
    "work.move_refused",
  );
  await expectError(
    await step(t, lander, q, "moved", { action: "main_moved", base: NEWER }),
    422,
    "work.move_refused",
  );
  expect(await ticket1(t)).toEqual(before);
});

test("main moved: back to Review with a fresh, uncounted review that settles at the new head", async () => {
  const t = await team();
  const [list, rev] = await acceptedDone(t);
  const lander = await queueDevice(t, "lander", 5);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  // An already-done entry never lands, and is never Done without a confirm of its own head.
  for (const [k, body] of [
    ["contained", { action: "contained", base: MAIN }],
    ["intent", intent("c", "c", 0)],
  ] as const) {
    await expectError(await step(t, lander, q, k, body), 422, "work.move_refused");
  }
  const counted = counts(t);
  const v = await ok(step(t, lander, q, "moved", { action: "main_moved", base: NEWER }));
  expect([v.state, v.phase]).toEqual(["review", "retired"]);
  const back = await ticket1(t);
  expect([back.state, back.waits ?? null]).toEqual(["review", null]);
  const after = counts(t);
  expect([after?.failed_reviews, after?.review_returns]).toEqual([
    counted?.failed_reviews,
    counted?.review_returns,
  ]);
  // A fresh review, checked on the newer main head: the candidate moves there.
  const h = await met(t, rev, list, "again", NEWER);
  expect((h.candidate as Json).head_sha).toBe(MAIN);
  const words = await thread(t, t.alex, back.thread_id);
  expect(words.some((l) => l.includes("Checked on a newer main head"))).toBe(true);
  const q2 = (await ok(take(t, lander, "two"))).entry as Json;
  expect((q2.source as Json).head).toBe(NEWER);
  // The old head is not the candidate's any more.
  await expectError(
    await step(t, lander, q2, "old", { action: "confirm", head_sha: MAIN }),
    422,
    "work.move_refused",
  );
  expect((await ticket1(t)).state).toBe("queue");
  const done = await ok(step(t, lander, q2, "new", { action: "confirm", head_sha: NEWER }));
  expect(done.state).toBe("done");
});

test("an end gives one kind: already_done with another is refused", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  const h = await ok(claim(t, builder, "build", list));
  const run = h.run as Json;
  const both = {
    fence: run.fence,
    key: "both",
    failed: "no",
    already_done: { head_sha: MAIN, evidence: EVIDENCE },
  };
  await expectError(await post(t, builder, finish(h), both), 400, "request.invalid");
  const short = {
    fence: run.fence,
    key: "short",
    already_done: { head_sha: "c0ffee", evidence: EVIDENCE },
  };
  await expectError(await post(t, builder, finish(h), short), 400, "request.invalid");
  expect((await ticket1(t)).state).toBe("running");
});
