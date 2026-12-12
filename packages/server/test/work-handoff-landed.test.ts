/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The hand-off `previous` of a fix says `landed: true` only for a Ticket that
// group review sent back from Done; every other fix and Run leaves it out.

import { expect, test } from "bun:test";
import { HandoffPrevious } from "@hitmeup/proto";
import { write } from "@hitmeup/store/src/conn.ts";
import { now } from "@hitmeup/store/src/project/index.ts";
import { sendBackTx } from "@hitmeup/store/src/project/request-groups-fix.ts";
import { getProjectDb } from "../src/projects.ts";
import { go, post } from "./board.ts";
import { queueDevice } from "./queue.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim, end } from "./runs.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const prevOf = (h: Json) => h.previous as Json;

/** A group g1 with a made branch, a built and accepted site#1, then sent back from Done by group review. */
async function sentBack(t: Team) {
  const [list, builder, rev] = await reviewSetup(t);
  const lander = await queueDevice(t, "lander", 3);
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const first = await build(t, builder, list, "build", "end");
  const review = await ok(claim(t, rev, "review", list));
  const done = await ok(post(t, rev, finish(review), verdict(review, "met", "met")));
  expect(done.ticket_state).toBe("accepted");
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => {
    c.run("UPDATE work_tickets SET state='done'");
    const landed = [{ ticket: "site#1", files: ["index.html"] }];
    const row = c.query<{ id: string }, []>("SELECT id FROM request_groups").get();
    const group = { id: row?.id ?? "", code: "g1" };
    const problems = [{ file: "index.html", why: "The title is missing." }];
    sendBackTx(c, group, "review", "a".repeat(40), problems, landed, "reviewer", now(db));
  });
  return { list, builder, rev, first };
}

test("a Ticket that group review sent back from Done starts its fix with a landed earlier result", async () => {
  const t = await team();
  const { list, builder, first } = await sentBack(t);
  const fix = await ok(claim(t, builder, "fix", list));
  expect((fix.run as Json).purpose).toBe("fix");
  expect(prevOf(fix)).toMatchObject({ run: (first.run as Json).id, landed: true });
  expect(HandoffPrevious.safeParse(prevOf(fix)).success).toBe(true);
});

test("a failed fix of a returned Ticket keeps the landed mark on the next attempt", async () => {
  const t = await team();
  const { list, builder, first } = await sentBack(t);
  const fix = await ok(claim(t, builder, "fix1", list));
  const failed = { fence: (fix.run as Json).fence, key: "f1", failed: "the program ended with 2" };
  await ok(post(t, builder, `/runs/${String((fix.run as Json).id)}/end`, failed));
  const retry = await ok(claim(t, builder, "fix2", list));
  expect(prevOf(retry)).toMatchObject({ run: (first.run as Json).id, landed: true });
});

test("a review-verdict fix after a send-back from Done has a previous result without landed", async () => {
  const t = await team();
  const { list, builder, rev } = await sentBack(t);
  const fix = await ok(claim(t, builder, "fix1", list));
  await ok(end(t, builder, fix.run as Json, "e2", 0));
  const asked = await ok(claim(t, rev, "r2", list));
  await ok(post(t, rev, finish(asked), verdict(asked, "v2", "not_met")));
  const next = await ok(claim(t, builder, "fix2", list));
  expect(prevOf(next).run).toBe((fix.run as Json).id);
  expect("landed" in prevOf(next)).toBe(false);
});

test("the fix of a review verdict has a previous result without landed", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const first = await build(t, builder, list, "b1", "e1");
  const asked = await ok(claim(t, rev, "r1", list));
  await ok(post(t, rev, finish(asked), verdict(asked, "v1", "not_met")));
  const fix = await ok(claim(t, builder, "fix", list));
  expect(prevOf(fix).run).toBe((first.run as Json).id);
  expect("landed" in prevOf(fix)).toBe(false);
  // Without `landed` the shape still passes validation.
  expect(HandoffPrevious.safeParse(prevOf(fix)).success).toBe(true);
});

test("the fix of an escalation has a previous result without landed", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  // reviewconv#1: the failed review at the limit (the third by default) waits
  // for a decision; the person's return then escalates to the stronger agent.
  for (const n of [0, 1, 2]) {
    await build(t, builder, list, `b${n}`, `e${n}`);
    const h = await ok(claim(t, rev, `r${n}`, list));
    await ok(post(t, rev, finish(h), verdict(h, `v${n}`, "not_met")));
  }
  await ok(go(t, t.alex, 1, "ready"));
  const fix = await ok(claim(t, builder, "esc", list));
  expect((fix.escalation as Json).stronger).toBe(true);
  expect(prevOf(fix)).not.toBeNull();
  expect("landed" in prevOf(fix)).toBe(false);
});

test("the fix after a resubmit has a previous result without landed", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const first = await build(t, builder, list, "b1", "e1");
  const asked = await ok(claim(t, rev, "r1", list));
  await ok(post(t, rev, finish(asked), verdict(asked, "v1", "not_met")));
  const fix = await ok(claim(t, builder, "fix1", list));
  const same = {
    fence: (fix.run as Json).fence,
    key: "same",
    unchanged: { head_sha: "b".repeat(40) },
    report: "Nothing to change.",
  };
  await ok(post(t, builder, finish(fix), same));
  const again = await ok(claim(t, rev, "r2", list));
  await ok(post(t, rev, finish(again), verdict(again, "v2", "not_met")));
  const next = await ok(claim(t, builder, "fix2", list));
  expect(prevOf(next).run).toBe((first.run as Json).id);
  expect("landed" in prevOf(next)).toBe(false);
});

test("a Run without a previous result is handed out as before", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  const h = await ok(claim(t, builder, "build", list));
  expect((h.run as Json).purpose).toBe("build");
  expect(h.previous).toBeNull();
});
