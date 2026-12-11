/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead round of a plan review over the API (no Rust counterpart): the
// review limit opens it with no person wait, a coordinator claims it, and it
// ends with approve, edit or a question for a person.

import { expect, test } from "bun:test";
import { workPlanReview } from "@hitmeup/store/src/project/work-plan-review.ts";
import { getProjectDb } from "../src/projects.ts";
import { sweepRuns } from "../src/work/sweep.ts";
import { get, post, send } from "./board.ts";
import { family, reviewer } from "./review.ts";
import { allowed, runnerDevice, tokenOf, webProfile } from "./runs.ts";
import { ask, coordinatorDevice, finish, report } from "./shape.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

const draft = (title = "Fix it") =>
  report({
    kind: "draft",
    spec: "Fix the bug.",
    assumptions: ["None."],
    tickets: [{ title, criteria: ["It opens."], profile: "web" }],
  });

const QUESTION = {
  text: "Which database holds the pages?",
  options: ["SQLite file", "Postgres server", "Plain files"],
  recommended: 2,
  why: "The Request names no storage and the rules do not say.",
};

/**
 * A Request whose reviewer returned the plan at the limit (one return), and
 * whose planner drafted again: the draft waits for the lead.
 */
async function atLimit() {
  const t = await team();
  const profile = await webProfile(t);
  const link = { github: "https://github.com/Acme/Shop", issues_intake: true, issues_auto: true };
  await ok(send(t, "PUT", t.alex, "/repos/web/link", link));
  const p = await coordinatorDevice(t, "planner", 3);
  await family(t, "planner", p.device_id, "first");
  void (await runnerDevice(t, "builder", 1));
  const planner = await tokenOf(t, p);
  const other = await reviewer(t, "reviewer", 2, "second");
  const db = getProjectDb(t.srv.state.projects, t.pid);
  await ok(send(t, "PUT", t.alex, "/settings/plan_review_rounds", { value: 1 }));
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
  const list = allowed(profile);
  const q = await ok(ask(t, planner, "shape", list));
  await ok(finish(t, planner, q, "draft", draft()));
  const h = await ok(post(t, other, "/plan-reviews/claim", { key: "review", allowed: [] }));
  const run = h.run as Json;
  const back = await ok(
    post(t, other, `/plan-reviews/${String(run.id)}/end`, {
      fence: run.fence,
      key: "r1",
      review: { kind: "return", remarks: "Cover the login bug too." },
    }),
  );
  expect(back.waits).toBe("lead");
  const q2 = await ok(ask(t, planner, "shape2", list));
  await ok(finish(t, planner, q2, "draft", draft("Fix it again")));
  return { t, db, code, planner, other };
}

type World = Awaited<ReturnType<typeof atLimit>>;

const claim = (s: World, who: string, key: string) =>
  post(s.t, who, "/plan-leads/claim", { key, allowed: [] });

const end = (s: World, h: Json, key: string, lead: Json) => {
  const run = h.run as Json;
  return post(s.t, s.planner, `/plan-leads/${String(run.id)}/end`, {
    fence: run.fence,
    key,
    lead,
  });
};

test("a Request at the plan review limit gets an open lead round and no person wait", async () => {
  const s = await atLimit();
  const r = await get(s.t, s.t.alex, `/requests/${s.code}`);
  const log = r.log as Json[];
  expect(log.some((e) => e.op === "plan_review_lead")).toBe(true);
  expect(log.some((e) => e.op === "plan_review_person")).toBe(false);
  expect([r.card_kind, r.plan_question]).toEqual([null, null]);
  // No reviewer is offered the draft any more.
  expect((await ok(post(s.t, s.other, "/plan-reviews/claim", { key: "x", allowed: [] }))).run).toBe(
    null,
  );
});

test("a coordinator claims the lead round with the Request, the plan and every earlier remark", async () => {
  const s = await atLimit();
  // A reviewer without the coordinator role is refused.
  await expectError(await claim(s, s.other, "no"), 403, "scope.forbidden");
  const h = await ok(claim(s, s.planner, "lead"));
  const run = h.run as Json;
  expect(run.purpose).toBe("plan_lead");
  expect(run.input).toBe("lead");
  expect(workPlanReview(s.db, String(run.id))?.state).toBe("running");
  const req = h.request as Json;
  expect([req.code, req.text]).toEqual([s.code, "Fix it."]);
  expect(String(req.spec)).toContain("Fix the bug.");
  expect(((h.shape as Json).plan as Json[]).map((x) => x.title)).toEqual(["Fix it again"]);
  expect((h.remarks as Json[]).map((m) => m.remarks)).toEqual(["Cover the login bug too."]);
  // The claim replays with the same key, and renews.
  expect(((await ok(claim(s, s.planner, "lead"))).run as Json).id).toBe(run.id);
  const renewed = await ok(
    post(s.t, s.planner, `/plan-leads/${String(run.id)}/renew`, { fence: run.fence }),
  );
  expect(typeof renewed.lease_until).toBe("number");
});

test("the lead's approve sets the Request to building", async () => {
  const s = await atLimit();
  const h = await ok(claim(s, s.planner, "lead"));
  const done = await ok(end(s, h, "a1", { kind: "approve", why: "It covers the Request." }));
  expect([done.request_state, done.verdict]).toEqual(["building", "approve"]);
  const r = await get(s.t, s.t.alex, `/requests/${s.code}`);
  expect(r.state).toBe("building");
  expect((r.log as Json[]).some((e) => e.op === "plan_lead_approved")).toBe(true);
});

test("the lead's edit stores the edited spec and tickets and sets the Request to building", async () => {
  const s = await atLimit();
  const h = await ok(claim(s, s.planner, "lead"));
  const tickets = [
    { title: "Fix the page", text: "", criteria: ["The page opens."], profile: "web" },
    { title: "Fix the login", criteria: ["Login works."], profile: "web", blocked_by: [1] },
  ];
  const done = await ok(
    end(s, h, "e1", {
      kind: "edit",
      why: "The login bug was missing.",
      spec: "Fix the page and the login.",
      tickets,
    }),
  );
  expect([done.request_state, done.verdict]).toEqual(["building", "edit"]);
  const r = await get(s.t, s.t.alex, `/requests/${s.code}`);
  expect(r.state).toBe("building");
  expect(String(r.spec)).toContain("Fix the page and the login.");
  expect((r.tickets as Json[]).map((x) => x.title)).toEqual(["Fix the page", "Fix the login"]);
  expect((r.log as Json[]).some((e) => e.op === "plan_lead_edited")).toBe(true);
});

test("an edit that breaks a planner's limits is refused and the round stays claimed", async () => {
  const s = await atLimit();
  const h = await ok(claim(s, s.planner, "lead"));
  const bad = await end(s, h, "e1", { kind: "edit", why: "Empty.", spec: "Spec.", tickets: [] });
  expect(bad.status).toBe(400);
  expect(workPlanReview(s.db, String((h.run as Json).id))?.state).toBe("running");
});

test("the lead's person call waits for a person and keeps the question and its options", async () => {
  const s = await atLimit();
  const h = await ok(claim(s, s.planner, "lead"));
  const done = await ok(end(s, h, "p1", { kind: "person", question: QUESTION }));
  expect([done.request_state, done.verdict, done.waits]).toEqual(["shaping", "person", "person"]);
  const r = await get(s.t, s.t.alex, `/requests/${s.code}`);
  expect(r.card_kind).toBe("decision");
  const q = r.plan_question as Json;
  expect(q.text).toBe(QUESTION.text);
  expect(q.options).toEqual(QUESTION.options);
  expect(r.plan_question).toEqual(QUESTION);
  expect((r.log as Json[]).some((e) => e.op === "plan_lead_person_call")).toBe(true);
  // The person picks an option: the plan is accepted.
  const pick = { kind: "pick", if_rev: r.rev, option: 2 };
  const decided = await ok(post(s.t, s.t.alex, `/requests/${s.code}/plan-decision`, pick));
  expect(decided.state).toBe("building");
});

test("the sweep reopens a claimed lead round whose lease was not renewed", async () => {
  const s = await atLimit();
  const h = await ok(claim(s, s.planner, "lead"));
  const id = String((h.run as Json).id);
  s.t.srv.clock.advance(11 * 60_000);
  sweepRuns(s.t.srv.state);
  expect(workPlanReview(s.db, id)?.state).toBe("open");
  await expectError(
    await end(s, h, "late", { kind: "approve", why: "Late." }),
    410,
    "work.run_gone",
  );
});
