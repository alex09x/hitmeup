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
// counterpart): Shaping happens with no person when the setting is on; the
// plan is accepted by the plan review (or a person), never by the planner, and
// everything stops for a person as before whenever something needs one.

import { expect, test } from "bun:test";
import { getProjectDb } from "../src/projects.ts";
import { get, post, reqMove, send } from "./board.ts";
import { approvePlan } from "./plan-approve.ts";
import { queueDevice } from "./queue.ts";
import { build, finish as endOf, family, reviewer, verdict } from "./review.ts";
import { allowed, claim, end, runnerDevice, tokenOf, webProfile } from "./runs.ts";
import { ask, coordinatorDevice, finish, report } from "./shape.ts";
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
  // The planner's family differs from the plan reviewer's, as the review requires.
  const p = await coordinatorDevice(t, "planner", 3);
  await family(t, "planner", p.device_id, "first");
  return {
    t,
    list: allowed(profile),
    builder: await tokenOf(t, d),
    rev: await reviewer(t, "reviewer", 2, "second"),
    planner: await tokenOf(t, p),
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

test("a trusted issue's draft is not self-approved; once accepted it reaches the Queue", async () => {
  const { t, list, builder, rev, planner } = await setup(true);
  const made = await issue(t, "acme");
  expect([made.state, made.auto, made.approval]).toEqual(["shaping", true, "none"]);
  const code = String(made.code);
  // Nobody has to act on it: it waits for its Coordinator.
  expect(await waitingFor(t, code)).toEqual([]);
  const q = await ok(ask(t, planner, "shape", list));
  expect((q.request as Json).code).toBe(code);
  const ended = await ok(finish(t, planner, q, "draft", draft()));
  // The planner does not accept its own plan: the Request waits in Shaping for the plan review.
  expect(ended.request_state).toBe("shaping");
  const drafted = await get(t, t.alex, `/requests/${code}`);
  expect([drafted.state, drafted.accepted_spec_rev, drafted.tickets]).toEqual([
    "shaping",
    null,
    [],
  ]);
  // The plan reviewer approves it; no person acts.
  approvePlan(getProjectDb(t.srv.state.projects, t.pid), code, "reviewer", "The plan covers it.");
  expect(await waitingFor(t, code)).toEqual([]);
  const r = await get(t, t.alex, `/requests/${code}`);
  expect([r.state, r.accepted_spec_rev]).toEqual(["building", r.spec_rev]);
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
  const { t, list, planner, rev } = await setup(true);
  const code = String((await issue(t, "acme")).code);
  const q = await ok(ask(t, planner, "shape", list));
  const questions = report({
    kind: "questions",
    questions: [{ text: "Which page?", options: ["Home", "About"], recommended: 1 }],
  });
  const ended = await ok(finish(t, planner, q, "questions", questions));
  // fa83b48e (intentional): under automatic approval the plan reviewer takes a
  // question round first, so the shape is in review, not yet with a person.
  expect([ended.request_state, ended.shape]).toEqual(["shaping", "review"]);
  expect(await waitingFor(t, code)).toEqual([]);
  // The eligible different-family reviewer hands the open question to a person.
  const h = await ok(post(t, rev, "/plan-reviews/claim", { key: "qr", allowed: [] }));
  const run = h.run as Json;
  const answers = [{ question: 1, kind: "person", why: "The page is a real choice." }];
  const done = await ok(
    post(t, rev, `/plan-reviews/${String(run.id)}/end`, {
      fence: run.fence,
      key: "qr-end",
      question_review: { answers },
    }),
  );
  expect(done.request_state).toBe("shaping");
  const r = await get(t, t.alex, `/requests/${code}`);
  const shape = r.shape as Json;
  expect([r.state, shape.status, shape.open]).toEqual(["shaping", "questions", [1]]);
  // The question stays unanswered: the Request waits once in the person's list.
  expect(await waitingFor(t, code)).toHaveLength(1);
  expect(await ok(ask(t, planner, "again", list))).toEqual({ run: null, why: null });
  const after = await get(t, t.alex, `/requests/${code}`);
  expect([after.state, (after.shape as Json).status]).toEqual(["shaping", "questions"]);
});

test("an unmet criterion or a red check is not accepted automatically", async () => {
  const { t, list, builder, rev, planner } = await setup(true);
  const code = String((await issue(t, "acme")).code);
  const q = await ok(ask(t, planner, "shape", list));
  await ok(finish(t, planner, q, "draft", draft()));
  approvePlan(getProjectDb(t.srv.state.projects, t.pid), code, "reviewer", "The plan covers it.");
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
