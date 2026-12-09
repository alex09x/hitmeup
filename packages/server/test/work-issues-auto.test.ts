/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The automatic path of a trusted author's issue Request (no Rust
// counterpart): Shaping, plan approval, acceptance and the Queue happen with
// no person when the setting is on, and stop for a person as before whenever
// something needs one.

import { expect, test } from "bun:test";
import { get, post, reqMove, send } from "./board.ts";
import { queueDevice } from "./queue.ts";
import { build, finish as endOf, family, reviewer, verdict } from "./review.ts";
import { allowed, claim, end, runnerDevice, tokenOf, webProfile } from "./runs.ts";
import { ask, coordinator, finish, report } from "./shape.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const draft = () =>
  report({
    kind: "draft",
    spec: "Fix the bug.",
    assumptions: ["None."],
    tickets: [{ title: "Fix it", criteria: ["It opens."], profile: "web" }],
  });

/** A project with repository `web` linked to GitHub, issue intake on and `auto` as given; the machines. */
async function setup(auto: boolean) {
  const t = await team();
  const profile = await webProfile(t);
  const link = { github: "https://github.com/Acme/Shop", issues_intake: true, issues_auto: auto };
  await ok(send(t, "PUT", t.alex, "/repos/web/link", link));
  const d = await runnerDevice(t, "builder", 1);
  await family(t, "builder", d.device_id, "first");
  return {
    t,
    list: allowed(profile),
    builder: await tokenOf(t, d),
    rev: await reviewer(t, "reviewer", 2, "second"),
    planner: await coordinator(t, "planner", 3),
    lander: await queueDevice(t, "lander", 4),
  };
}

const issue = (t: Team, author: string) =>
  ok(
    send(t, "POST", t.alex, "/repos/web/issues", {
      chat: "#ops",
      number: 5,
      title: "It is broken",
      text: "Fix it.",
      url: "https://github.com/acme/shop/issues/5",
      author,
    }),
  );

const waitingFor = async (t: Team, code: unknown) =>
  ((await get(t, t.alex, "/waiting")).items as Json[]).filter((i) => i.name === code);

test("a trusted issue with the setting on reaches the Queue with no person", async () => {
  const { t, list, builder, rev, planner } = await setup(true);
  const made = await issue(t, "acme");
  expect([made.state, made.auto, made.approval]).toEqual(["shaping", true, "none"]);
  const code = String(made.code);
  // Nobody has to act on it: it waits for its Coordinator.
  expect(await waitingFor(t, code)).toEqual([]);
  const q = await ok(ask(t, planner, "shape", list));
  expect((q.request as Json).code).toBe(code);
  const ended = await ok(finish(t, planner, q, "draft", draft()));
  expect(ended.request_state).toBe("building");
  const r = await get(t, t.alex, `/requests/${code}`);
  expect([r.state, r.accepted_spec_rev]).toEqual(["building", r.spec_rev]);
  expect(ended.rev).toBe(r.rev);
  const path = `/requests/${code}/tickets/1`;
  expect((await get(t, t.alex, path)).state).toBe("ready");
  await build(t, builder, list, "build", "end");
  expect((await get(t, t.alex, path)).state).toBe("review");
  const h = await ok(claim(t, rev, "review", list));
  const done = await ok(post(t, rev, endOf(h), verdict(h, "met", "met")));
  expect(done.ticket_state).toBe("accepted");
  expect((await get(t, t.alex, path)).state).toBe("queue");
  expect(await waitingFor(t, code)).toEqual([]);
});

test("with the setting off the same Request waits for a person at each step", async () => {
  const { t, list, planner } = await setup(false);
  const made = await issue(t, "acme");
  expect([made.state, made.auto]).toEqual(["inbox", false]);
  const code = String(made.code);
  expect(await waitingFor(t, code)).toHaveLength(1);
  const q = await ok(ask(t, planner, "shape", list));
  const ended = await ok(finish(t, planner, q, "draft", draft()));
  expect(ended.request_state).toBe("shaping");
  const r = await get(t, t.alex, `/requests/${code}`);
  expect([r.state, r.accepted_spec_rev, r.tickets]).toEqual(["shaping", null, []]);
  expect(await waitingFor(t, code)).toHaveLength(1);
  expect((await ok(reqMove(t, t.alex, code, "building"))).state).toBe("building");
});

test("a question to a person stops an automatic Request", async () => {
  const { t, list, planner } = await setup(true);
  const code = String((await issue(t, "acme")).code);
  const q = await ok(ask(t, planner, "shape", list));
  const questions = report({
    kind: "questions",
    questions: [{ text: "Which page?", options: ["Home", "About"], recommended: 1 }],
  });
  const ended = await ok(finish(t, planner, q, "questions", questions));
  expect([ended.request_state, ended.shape]).toEqual(["shaping", "questions"]);
  expect(await waitingFor(t, code)).toHaveLength(1);
});

test("an unmet criterion or a red check is not accepted automatically", async () => {
  const { t, list, builder, rev, planner } = await setup(true);
  const code = String((await issue(t, "acme")).code);
  const q = await ok(ask(t, planner, "shape", list));
  await ok(finish(t, planner, q, "draft", draft()));
  const path = `/requests/${code}/tickets/1`;
  // A red check: the Ticket goes back to Ready, never to Review.
  const red = await ok(claim(t, builder, "red", list));
  await ok(end(t, builder, red.run as Json, "red-end", 1));
  expect((await get(t, t.alex, path)).state).toBe("ready");
  await build(t, builder, list, "green", "green-end");
  // An unmet criterion: a fix round, not Accepted and not the Queue.
  const h = await ok(claim(t, rev, "review", list));
  const done = await ok(post(t, rev, endOf(h), verdict(h, "unmet", "not_met")));
  expect(done.ticket_state).toBe("ready");
  expect((await get(t, t.alex, path)).state).toBe("ready");
});

test("an external author's Request is never automatic", async () => {
  const { t } = await setup(true);
  const made = await issue(t, "mallory");
  expect([made.state, made.auto, made.approval]).toEqual(["inbox", false, "pending"]);
});
