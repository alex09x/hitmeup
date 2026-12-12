/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project without product code: its Tickets are actions by the project's
// rules, its profile has no checks. One Ticket goes through the builder, the
// reviewer and the Queue to done with no check report, no test scope and no
// test runner asked of anyone.

import { expect, test } from "bun:test";
import { get, post, send } from "./board.ts";
import { observed, queueDevice, step } from "./queue.ts";
import { finish, reviewSetup, verdict } from "./review.ts";
import { allowed, claim, endBody } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

const entry = async (r: Promise<Response>) => (await ok(r)).entry as Json;

test("c1: a Ticket of a profile with no checks goes through builder, reviewer and Queue to done", async () => {
  const t = await team();
  const [, builder, rev] = await reviewSetup(t);
  const bare = await ok(send(t, "PUT", t.alex, "/profiles/bare", { repo: "web", checks: [] }));
  await ok(
    post(t, t.alex, "/requests/site/tickets", {
      title: "Call the archive API",
      criteria: ["it is called"],
      profile: "bare",
    }),
  );
  // A Ticket with no blockers is Ready already.
  const list = allowed(bare);
  // The builder: no check, no test scope in the result.
  const h = await ok(claim(t, builder, "build", list));
  expect((h.profile as Json).checks).toEqual([]);
  const body = endBody(h.run as Json, "end", 0);
  (body.result as Json).checks = [];
  const built = await ok(post(t, builder, `/runs/${String((h.run as Json).id)}/end`, body));
  expect(built.ticket_state).toBe("review");
  // The reviewer is handed no check evidence and gives a verdict.
  const r = await ok(claim(t, rev, "review", list));
  expect((r.candidate as Json).checks).toEqual([]);
  const done = await ok(post(t, rev, finish(r), verdict(r, "v1", "met")));
  expect(done.ticket_state).toBe("accepted");
  // The Queue lands the commit the builder made on the profile's own (empty) checks.
  const a = await queueDevice(t, "lander", 3);
  const q = await entry(post(t, a, "/queue/claim", { repo: "web", key: "take", allowed: list }));
  const source = q.source as Json;
  expect((source.checked as Json).checks).toEqual([]);
  const land = {
    action: "intent",
    old: source.base,
    head: source.head,
    checks: [],
    checked_by: (source.checked as Json).run,
  };
  expect((await ok(step(t, a, q, "intent", land))).phase).toBe("landing");
  const head = String(source.head)[0] ?? "";
  expect((await ok(step(t, a, q, "seen", observed(head, true)))).state).toBe("done");
  const tk = await get(t, t.alex, "/requests/site/tickets/2");
  expect([tk.state, tk.waits]).toEqual(["done", null]);
});
