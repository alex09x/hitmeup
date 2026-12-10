/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A group's Requests are built one after another and their Tickets land on
// the group's branch (no Rust counterpart): the next Request gets no Run until
// the Tickets of the one before have landed, a proposed group builds nothing,
// the Queue's hand-off of a group's Ticket names the group's branch and lands
// it by direct push, and a Ticket outside any group is handed off as before.

import { expect, test } from "bun:test";
import { get, go, post, reqMove, send } from "./board.ts";
import { intent, observed, queueDevice, step, take } from "./queue.ts";
import { allowed, claim, end, ready, runner } from "./runs.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const GROUPS = "/v1/projects/shop/request-groups";

/** A second Request in Building with its Ticket 1 Ready; its code. */
async function footer(t: Team): Promise<string> {
  const made = await ok(
    post(t, t.alex, "/requests", { chat: "#ops", title: "Footer: add one", text: "A footer." }),
  );
  const code = String(made.code);
  await ok(reqMove(t, t.alex, code, "shaping"));
  const rev = (await get(t, t.alex, `/requests/${code}`)).rev;
  await ok(
    send(t, "PUT", t.alex, `/requests/${code}/spec`, { spec: "Goal: a footer.", if_rev: rev }),
  );
  await ok(reqMove(t, t.alex, code, "building"));
  const body = { title: "Write the footer", criteria: ["it shows"], profile: "web" };
  await ok(post(t, t.alex, `/requests/${code}/tickets`, body));
  const path = `/requests/${code}/tickets/1`;
  const ticketRev = (await get(t, t.alex, path)).rev;
  await ok(post(t, t.alex, `${path}/move`, { to: "ready", if_rev: ticketRev }));
  return code;
}

const decide = (t: Team, requests: string[]) =>
  ok(
    call(t.srv, "POST", GROUPS, t.alex, {
      groups: [{ requests, reason: "One footer, one page." }],
    }),
  );

/** The code of the Request a claimed Run belongs to. */
const requestOf = (h: Json) => String((h.request as Json).code);

/** The Queue device `lander` asks for the branches it has to make, then reports `code` made. */
const branches = async (t: Team, lander: string): Promise<Json> =>
  ok(post(t, lander, "/queue/branches", { repo: "web" }));
const made = (t: Team, lander: string, code: string) =>
  ok(post(t, lander, `/queue/branches/${code}/made`, { repo: "web" }));

test("the branch of a group is made from the base when it starts, and no Request is built before", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const lander = await queueDevice(t, "lander", 3);
  const [builder] = await runner(t, "builder", 1);
  await decide(t, ["site"]);
  // The group is approved but its branch is not made: nothing is handed out.
  expect((await ok(claim(t, builder, "early", list))).run).toBeNull();
  const asked = await branches(t, lander);
  expect(asked.repo).toMatchObject({ name: "web", base: "main" });
  expect(asked.groups).toMatchObject([{ code: "g1", branch: "hmu/group/g1" }]);
  expect((await get(t, t.alex, "/request-groups/g1")).state).toBe("working");
  // Still not made: asking again names it again, and nothing is handed out.
  expect((await branches(t, lander)).groups).toHaveLength(1);
  expect((await ok(claim(t, builder, "still", list))).run).toBeNull();
  expect((await made(t, lander, "g1")).made).toBe(true);
  expect((await branches(t, lander)).groups).toEqual([]);
  // Reporting it again after a restart changes nothing.
  expect((await made(t, lander, "g1")).made).toBe(false);
  expect(requestOf(await ok(claim(t, builder, "go", list)))).toBe("site");
});

test("only the Queue device of the repository asks for or reports a group's branch", async () => {
  const t = await team();
  await ready(t);
  await decide(t, ["site"]);
  const [builder] = await runner(t, "builder", 1);
  const body = { repo: "web" };
  expect((await post(t, builder, "/queue/branches", body)).status).toBe(403);
  expect((await post(t, builder, "/queue/branches/g1/made", body)).status).toBe(403);
});

test("the second Request of a group gets no Run until the first one's Ticket has landed on the group's branch", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const second = await footer(t);
  const lander = await queueDevice(t, "lander", 3);
  await decide(t, ["site", second]);
  await branches(t, lander);
  await made(t, lander, "g1");
  const [first] = await runner(t, "builder", 1);
  const [other] = await runner(t, "other", 2);
  const one = await ok(claim(t, first, "one", list));
  expect(requestOf(one)).toBe("site");
  // Another builder asks while the first Request is not done: the second one is not handed out.
  expect((await ok(claim(t, other, "early", list))).run).toBeNull();
  await ok(end(t, first, one.run as Json, "end-one", 0));
  await ok(go(t, t.alex, 1, "accepted"));
  expect((await ok(claim(t, other, "still", list))).run).toBeNull();
  // The Queue's entry names the group's branch and lands by direct push; the base is the repository's.
  const q = (await ok(take(t, lander, "take"))).entry as Json;
  expect(q.group_branch).toBe("hmu/group/g1");
  expect(q.landing).toBe("direct");
  expect((q.repo as Json).base).toBe("main");
  expect((await ok(step(t, lander, q, "intent", intent("a", "b", 0)))).phase).toBe("landing");
  // Landing the Ticket does not start the next Request until the Queue has seen it on the branch.
  expect((await ok(claim(t, other, "landing", list))).run).toBeNull();
  expect((await ok(step(t, lander, q, "seen", observed("b", true)))).state).toBe("done");
  const two = await ok(claim(t, other, "late", list));
  expect(requestOf(two)).toBe(second);
  expect((await get(t, t.alex, "/request-groups/g1")).state).toBe("working");
});

test("a group that waits for a person's approval builds nothing", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  await ok(send(t, "PUT", t.alex, "/settings/groups_need_approval", { value: true }));
  await decide(t, ["site"]);
  const [builder] = await runner(t, "builder", 1);
  expect((await ok(claim(t, builder, "held", list))).run).toBeNull();
  await ok(call(t.srv, "POST", `${GROUPS}/g1/approve`, t.alex, {}));
  // Approved: the branch is made before the first Request is built.
  expect((await ok(claim(t, builder, "branchless", list))).run).toBeNull();
  const lander = await queueDevice(t, "lander", 3);
  expect((await branches(t, lander)).groups).toHaveLength(1);
  await made(t, lander, "g1");
  expect(requestOf(await ok(claim(t, builder, "go", list)))).toBe("site");
});

test("a Ticket outside any group is handed to the Queue for the base, as before", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [builder] = await runner(t, "builder", 1);
  const h = await ok(claim(t, builder, "build", list));
  await ok(end(t, builder, h.run as Json, "end", 0));
  await ok(go(t, t.alex, 1, "accepted"));
  const lander = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, lander, "take"))).entry as Json;
  expect(q.group_branch).toBeUndefined();
  expect((q.repo as Json).base).toBe("main");
});
