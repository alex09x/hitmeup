/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A review of a candidate the Queue rebuilt after a person accepted the Ticket
// is told that acceptance; a first review is told nothing.

import { expect, test } from "bun:test";
import { get, post } from "./board.ts";
import { intent, observed, queueDevice, step, take } from "./queue.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

const NOTE = "The heading is there; the page is done.";
const entry = async (r: Promise<Response>) => (await ok(r)).entry as Json;

test("a review after a person's acceptance carries it; a first review carries nothing", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const built = await build(t, builder, list, "build", "end");
  const first0 = await ok(claim(t, rev, "r0", list));
  const headBefore = (first0.candidate as Json).head_sha;
  const body = verdict(first0, "v0", "cannot_check");
  ((body.review as Json).verdict as Json).findings = [
    { path: "index.html", line: 1, text: "Check the heading", severity: "minor", blocking: false },
  ];
  await ok(post(t, rev, finish(first0), body));
  const path = "/requests/site/tickets/1";
  const at = (await get(t, t.alex, path)).rev;
  expect((await get(t, t.alex, path)).review_rounds).toBe(1);
  await ok(post(t, t.alex, `${path}/move`, { to: "accepted", if_rev: at, note: NOTE }));
  expect((await get(t, t.alex, path)).review_rounds).toBe(1);
  const q = await queueDevice(t, "lander", 3);
  const first = await entry(take(t, q, "take"));
  await ok(step(t, q, first, "intent", intent("a", "b", 0)));
  await ok(step(t, q, first, "changed", observed("c", false)));
  const next = await entry(take(t, q, "again"));
  const re = { ...intent("c", "d", 0), action: "recheck" };
  expect((await ok(step(t, q, next, "recheck", re))).state).toBe("review");
  const review = await ok(claim(t, rev, "r1", list));
  const cand = review.candidate as Json;
  expect(cand.head_sha).toBe("d".repeat(40));
  const was = (built.run as Json).id;
  expect(was).not.toBe(cand.id);
  const earlier = cand.earlier_acceptance as Json;
  expect(earlier.kind).toBe("person");
  expect(earlier.note).toBe(NOTE);
  expect(earlier.head_sha).toBe(headBefore);
  const v = earlier.verdict as Json;
  const criteria = v.criteria as Json[];
  expect(criteria.map((x) => [x.id, x.outcome])).toEqual([["c1", "cannot_check"]]);
  expect((v.findings as Json[])[0]?.text).toBe("Check the heading");
});

test("a candidate reviewed for the first time has no earlier acceptance", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const review = await ok(claim(t, rev, "r0", list));
  expect("earlier_acceptance" in (review.candidate as Json)).toBe(false);
});
