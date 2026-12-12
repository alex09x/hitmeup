/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the Queue hand-off says about its Ticket: the Request code, the Ticket's
// number, how many Tickets the Request has, its text, and for an issue Request
// the issue number and URL (no Rust counterpart).

import { expect, test } from "bun:test";
import { building, post, reqMove, send, site, ticket } from "./board.ts";
import { accepted, queueDevice, take } from "./queue.ts";
import { build, finish as endOf, family, reviewer, verdict } from "./review.ts";
import { allowed, claim, end, runner, runnerDevice, tokenOf, webProfile } from "./runs.ts";
import { ask, coordinator, finish, report } from "./shape.ts";
import { type Json, ok, team } from "./team.ts";

const entry = async (r: Promise<Response>) => (await ok(r)).entry as Json;

test("the hand-off of the second of three Tickets names its Request and place", async () => {
  const t = await team();
  await site(t);
  await building(t);
  const list = allowed(await webProfile(t));
  const base = { criteria: ["it opens"], profile: "web" };
  await ticket(t, { ...base, title: "First change" });
  await ticket(t, { ...base, title: "Second change", text: "Add the footer." });
  await ticket(t, { ...base, title: "Third change" });
  // Tickets with no blockers are Ready already, and a claim takes them in order:
  // the first is built and sent to Review, so the second is the one accepted.
  const [b] = await runner(t, "builder", 1);
  const first = await ok(claim(t, b, "build-1", list));
  await ok(end(t, b, first.run as Json, "end-1", 0));
  await accepted(t, 2, b, list);
  const a = await queueDevice(t, "lander", 2);
  const got = await entry(take(t, a, "take"));
  expect(got.name).toBe("site#2");
  expect([got.request_code, got.ticket_n, got.ticket_count]).toEqual(["site", 2, 3]);
  expect(got.text).toBe("Add the footer.");
  expect(got.issue).toBeUndefined();
  expect(got.issue_url).toBeUndefined();
});

test("the hand-off of an issue Request carries the issue number and URL", async () => {
  const t = await team();
  const profile = await webProfile(t);
  const link = { github: "https://github.com/Acme/Shop", issues_intake: true, issues_auto: true };
  await ok(send(t, "PUT", t.alex, "/repos/web/link", link));
  const d = await runnerDevice(t, "builder", 1);
  await family(t, "builder", d.device_id, "first");
  const builder = await tokenOf(t, d);
  const rev = await reviewer(t, "reviewer", 2, "second");
  const planner = await coordinator(t, "planner", 3);
  const lander = await queueDevice(t, "lander", 4);
  const list = allowed(profile);
  const made = await ok(
    send(t, "POST", t.alex, "/repos/web/issues", {
      chat: "#ops",
      number: 5,
      title: "It is broken",
      text: "Fix it.",
      url: "https://github.com/acme/shop/issues/5",
      author: "acme",
    }),
  );
  const code = String(made.code);
  const q = await ok(ask(t, planner, "shape", list));
  const plan = report({
    kind: "draft",
    spec: "Fix the bug.",
    assumptions: ["None."],
    tickets: [{ title: "Fix it", criteria: ["It opens."], profile: "web" }],
  });
  await ok(finish(t, planner, q, "draft", plan));
  // The planner does not accept its plan: a person stands in for the plan review.
  await ok(reqMove(t, t.alex, code, "building"));
  await build(t, builder, list, "build", "end");
  const h = await ok(
    post(t, rev, "/runs/claim", { key: "review", machine: "studio", allowed: list }),
  );
  await ok(post(t, rev, endOf(h), verdict(h, "met", "met")));
  const got = await entry(take(t, lander, "take"));
  expect([got.request_code, got.ticket_n, got.ticket_count]).toEqual([code, 1, 1]);
  expect([got.issue, got.issue_url]).toEqual([5, "https://github.com/acme/shop/issues/5"]);
});
