/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The plan review over the API (no Rust counterpart): a reviewer of another
// model family claims and ends it, a person decides a question, and a lease
// that is not renewed expires in the sweep.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { workPlanReview } from "@hitmeup/store/src/project/work-plan-review.ts";
import { getProjectDb } from "../src/projects.ts";
import { sweepRuns } from "../src/work/sweep.ts";
import { get, post, send } from "./board.ts";
import { family, reviewer } from "./review.ts";
import { allowed, runnerDevice, tokenOf, webProfile } from "./runs.ts";
import { ask, coordinatorDevice, finish, report } from "./shape.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";
import { setup as setupMachine, teamMachine } from "./worker.ts";

const draft = () =>
  report({
    kind: "draft",
    spec: "Fix the bug.",
    assumptions: ["None."],
    tickets: [{ title: "Fix it", criteria: ["It opens."], profile: "web" }],
  });

const QUESTION = {
  text: "Which database holds the pages?",
  options: ["SQLite file", "Postgres server", "Plain files"],
  recommended: 1,
  why: "The Request names no storage and the rules do not say.",
};

/** A project with a planner (family first), a reviewer (second) and a same-family reviewer. */
async function setup() {
  const t = await team();
  const profile = await webProfile(t);
  const link = { github: "https://github.com/Acme/Shop", issues_intake: true, issues_auto: true };
  await ok(send(t, "PUT", t.alex, "/repos/web/link", link));
  const p = await coordinatorDevice(t, "planner", 3);
  await family(t, "planner", p.device_id, "first");
  void (await runnerDevice(t, "builder", 1));
  return {
    t,
    list: allowed(profile),
    planner: await tokenOf(t, p),
    other: await reviewer(t, "reviewer", 2, "second"),
    same: await reviewer(t, "twin", 5, "first"),
  };
}

const issue = (t: Team) =>
  ok(
    send(t, "POST", t.alex, "/repos/web/issues", {
      chat: "#ops",
      number: 5,
      title: "It is broken",
      text: "Fix it.",
      url: "https://github.com/acme/shop/issues/5",
      author: "acme",
    }),
  );

/** A Request whose draft waits for a review: its code. */
async function drafted(s: Awaited<ReturnType<typeof setup>>): Promise<string> {
  const code = String((await issue(s.t)).code);
  const q = await ok(ask(s.t, s.planner, "shape", s.list));
  await ok(finish(s.t, s.planner, q, "draft", draft()));
  return code;
}

const claim = (t: Team, who: string, key: string) =>
  post(t, who, "/plan-reviews/claim", { key, allowed: [] });

const end = (t: Team, who: string, h: Json, key: string, review: Json) => {
  const run = h.run as Json;
  return post(t, who, `/plan-reviews/${String(run.id)}/end`, { fence: run.fence, key, review });
};

test("a reviewer of another family claims and approves; the same family is refused", async () => {
  const s = await setup();
  const code = await drafted(s);
  // c1: an agent of the planner's family may not review its plan.
  const refused = await claim(s.t, s.same, "twin");
  await expectError(refused, 422, "work.move_refused");
  expect(((await get(s.t, s.t.alex, `/requests/${code}`)).state as string) === "shaping").toBe(
    true,
  );
  const h = await ok(claim(s.t, s.other, "review"));
  const replay = await ok(claim(s.t, s.other, "review"));
  expect((replay.run as Json).id).toBe((h.run as Json).id);
  const done = await ok(end(s.t, s.other, h, "done", { kind: "approve", why: "It covers it." }));
  expect([done.request_state, done.verdict]).toEqual(["building", "approve"]);
  const r = await get(s.t, s.t.alex, `/requests/${code}`);
  expect([r.state, r.accepted_spec_rev]).toEqual(["building", r.spec_rev]);
  expect((r.tickets as Json[]).length).toBe(1);
  // The end repeats with the same key; nothing waits for a review any more.
  expect(await ok(end(s.t, s.other, h, "done", { kind: "approve", why: "It covers it." }))).toEqual(
    done,
  );
  expect((await ok(claim(s.t, s.other, "again"))).run).toBeNull();
});

test("a plan review stays pending while its alternate family is below the review threshold", async () => {
  const s = await setup();
  const code = await drafted(s);
  const [id, token] = await teamMachine(s.t.srv, s.t.alex, 71);
  await ok(
    call(s.t.srv, "PUT", "/v1/projects/shop/worker-team", s.t.alex, {
      ...setupMachine(id),
      group: "ops",
    }),
  );
  const agent = { agent: "reviewer", family: "second", models: ["review-model"], free: true };
  const routing = (quota?: { threshold: number; left: number; resets_at: null }) => ({
    fallback_seconds: 30,
    agents: [{ ...agent, quota }],
  });
  const request = (key: string, review_routing: ReturnType<typeof routing>) =>
    ok(
      post(s.t, s.other, "/plan-reviews/claim", {
        key,
        review_routing,
      }),
    );
  const q = routing({ threshold: 0.2, left: 0.1, resets_at: null });
  expect(
    (
      await call(s.t.srv, "PUT", "/v1/worker/report", token, {
        recipes: [],
        templates: [],
        slot: 1,
        review_routing: q,
      })
    ).status,
  ).toBe(204);
  const card = async () => {
    const board = await get(s.t, s.t.alex, "/board");
    return (board.requests as Json[]).find((r) => r.code === code);
  };
  expect((await card())?.limit_wait).toMatchObject({
    reason: expect.stringContaining("20 % review threshold"),
  });
  const waiting = await request("waiting", q);
  expect(waiting.run).toBeNull();
  expect(waiting.why).toContain("second): under the 20 % review threshold");
  expect((await request("waiting-again", q)).why).toBe(waiting.why);
  const db = getProjectDb(s.t.srv.state.projects, s.t.pid);
  const submitted = write(db, (c) => {
    const row = c
      .query<{ created_at: number }, []>(
        "SELECT created_at FROM work_log WHERE op='shape_finished'",
      )
      .get();
    if (row === null) throw new Error("missing draft submission");
    c.run("UPDATE work_requests SET updated_at=?1 WHERE code=?2", [row.created_at + 30_000, code]);
    return row.created_at;
  });
  const h = await request("ready", routing());
  expect(h.run).not.toBeNull();
  expect(h.review_ready_at).toBe(submitted);
  expect((await card())?.limit_wait).toBeUndefined();
});

test("the claim carries the Request text, the answers, the spec, the plan and the rules", async () => {
  const s = await setup();
  const code = String((await issue(s.t)).code);
  await ok(send(s.t, "PUT", s.t.alex, "/rules", { base: 0, text: "No new files.", keys: ["k1"] }));
  const q = await ok(ask(s.t, s.planner, "shape1", s.list));
  const questions = report({
    kind: "questions",
    questions: [{ text: "Which page?", options: ["Home", "About"], recommended: 1 }],
  });
  await ok(finish(s.t, s.planner, q, "questions", questions));
  // The question round is reviewed first; the reviewer hands its only question to a person.
  const round = await ok(claim(s.t, s.other, "round"));
  const handed = { answers: [{ question: 1, kind: "person", why: "A real choice." }] };
  await ok(
    post(s.t, s.other, `/plan-reviews/${String((round.run as Json).id)}/end`, {
      fence: (round.run as Json).fence,
      key: "round-end",
      question_review: handed,
    }),
  );
  const r0 = await get(s.t, s.t.alex, `/requests/${code}`);
  await ok(
    post(s.t, s.t.alex, `/requests/${code}/answer`, { if_rev: r0.rev, round: 1, choices: "1b" }),
  );
  const q2 = await ok(ask(s.t, s.planner, "shape2", s.list));
  await ok(finish(s.t, s.planner, q2, "draft", draft()));
  const h = await ok(claim(s.t, s.other, "review"));
  const run = h.run as Json;
  // The review of the question round was the Request's first review.
  expect([run.purpose, run.round]).toEqual(["plan_review", 2]);
  const req = h.request as Json;
  expect([req.code, req.text]).toEqual([code, "Fix it."]);
  expect(String(req.spec)).toContain("Fix the bug.");
  const shape = h.shape as Json;
  expect(shape.answers).toEqual([2]);
  expect((shape.plan as Json[]).map((x) => x.title)).toEqual(["Fix it"]);
  expect(h.rules).toEqual({ revision: 1, text: "No new files.", keys: ["k1"] });
  expect(h.decisions).toEqual([]);
});

test("return and person results leave the Request in the matching state", async () => {
  const s = await setup();
  const code = await drafted(s);
  const h = await ok(claim(s.t, s.other, "review"));
  const back = await ok(end(s.t, s.other, h, "r1", { kind: "return", remarks: "Cover the bug." }));
  expect([back.request_state, back.verdict]).toEqual(["shaping", "return"]);
  let r = await get(s.t, s.t.alex, `/requests/${code}`);
  expect((r.shape as Json).status).toBe("ready");
  // The planner gets the remarks, drafts again; the reviewer calls a person.
  const q = await ok(ask(s.t, s.planner, "shape2", s.list));
  expect((q.shape as Json).feedback).toBe("Cover the bug.");
  await ok(finish(s.t, s.planner, q, "draft", draft()));
  const h2 = await ok(claim(s.t, s.other, "review2"));
  const asked = await ok(end(s.t, s.other, h2, "p1", { kind: "person", question: QUESTION }));
  expect([asked.request_state, asked.verdict, asked.waits]).toEqual([
    "shaping",
    "person",
    "person",
  ]);
  r = await get(s.t, s.t.alex, `/requests/${code}`);
  expect((r.shape as Json).status).toBe("draft");
  expect((r.log as Json[]).some((e) => e.op === "plan_person_call")).toBe(true);
  // A call waiting for a person is not sent to another review.
  expect((await ok(claim(s.t, s.other, "review3"))).run).toBeNull();
});

test("a person decides the question: refused for an agent and a stale rev; a pick approves", async () => {
  const s = await setup();
  const code = await drafted(s);
  const h = await ok(claim(s.t, s.other, "review"));
  await ok(end(s.t, s.other, h, "p1", { kind: "person", question: QUESTION }));
  const path = `/requests/${code}/plan-decision`;
  const r = await get(s.t, s.t.alex, `/requests/${code}`);
  const pick = { kind: "pick", if_rev: r.rev, option: 2 };
  await expectError(await post(s.t, s.other, path, pick), 403, "scope.forbidden");
  await expectError(await post(s.t, s.t.alex, path, { ...pick, if_rev: 0 }), 409, "work.stale");
  expect((await post(s.t, s.t.alex, path, { ...pick, option: 9 })).status).toBe(422);
  const done = await ok(post(s.t, s.t.alex, path, pick));
  expect([done.state, done.accepted_spec_rev]).toEqual(["building", done.spec_rev]);
  const note = ((done.log as Json[]).findLast((e) => e.op === "plan_decided") as Json).note;
  expect(String(note)).toContain("Postgres server");
  // The decision was made: the same one again is stale.
  await expectError(await post(s.t, s.t.alex, path, pick), 409, "work.stale");
});

test("a person's return with a note sends the draft back, and the next review sees the decision", async () => {
  const s = await setup();
  const code = await drafted(s);
  const h = await ok(claim(s.t, s.other, "review"));
  await ok(end(s.t, s.other, h, "p1", { kind: "person", question: QUESTION }));
  const r = await get(s.t, s.t.alex, `/requests/${code}`);
  const path = `/requests/${code}/plan-decision`;
  const back = await ok(
    post(s.t, s.t.alex, path, {
      kind: "return",
      if_rev: r.rev,
      option: 3,
      note: "Keep it simple.",
    }),
  );
  expect([back.state, (back.shape as Json).status]).toEqual(["shaping", "ready"]);
  const q = await ok(ask(s.t, s.planner, "shape2", s.list));
  expect(String((q.shape as Json).feedback)).toContain("Keep it simple.");
  await ok(finish(s.t, s.planner, q, "draft", draft()));
  const next = await ok(claim(s.t, s.other, "review2"));
  const seen = next.decisions as Json[];
  expect(seen.map((d) => d.op)).toEqual(["plan_decision_return"]);
  expect(String(seen[0]?.note)).toContain("Keep it simple.");
});

test("the claim names the family of the Shape Run that wrote the draft", async () => {
  const s = await setup();
  await drafted(s);
  const h = await ok(claim(s.t, s.other, "review"));
  expect(h.planner).toEqual({ family: "first" });
});

test("the claim says planner.family is null when the Shape Run has no recorded family", async () => {
  for (const blank of [null, "  "]) {
    const s = await setup();
    await drafted(s);
    // The server refuses a first claim for an unknown planner family, so the family is lost after it:
    // the replay of the claim (an older plan, a source row without a family) still answers.
    const first = await ok(claim(s.t, s.other, "review"));
    expect(first.planner).toEqual({ family: "first" });
    const db = getProjectDb(s.t.srv.state.projects, s.t.pid);
    write(db, (c) => c.run("UPDATE work_sources SET family=?1", [blank]));
    const h = await ok(claim(s.t, s.other, "review"));
    expect((h.run as Json).id).toBe((first.run as Json).id);
    expect(h.planner).toEqual({ family: null });
  }
});

test("the sweep expires a plan review that was not renewed", async () => {
  const s = await setup();
  await drafted(s);
  const h = await ok(claim(s.t, s.other, "review"));
  const id = String((h.run as Json).id);
  const db = getProjectDb(s.t.srv.state.projects, s.t.pid);
  expect(workPlanReview(db, id)?.state).toBe("running");
  s.t.srv.clock.advance(11 * 60_000);
  sweepRuns(s.t.srv.state);
  expect(workPlanReview(db, id)?.state).toBe("expired");
  await expectError(
    await end(s.t, s.other, h, "late", { kind: "approve", why: "Late." }),
    410,
    "work.run_gone",
  );
});

test("the claim of a later round carries the earlier remarks and the round number", async () => {
  const s = await setup();
  await drafted(s);
  const first = await ok(claim(s.t, s.other, "review"));
  expect((first.run as Json).round).toBe(1);
  expect(first.feedback).toBeNull();
  await ok(end(s.t, s.other, first, "r1", { kind: "return", remarks: "Cover the bug." }));
  const q = await ok(ask(s.t, s.planner, "shape2", s.list));
  await ok(finish(s.t, s.planner, q, "draft", draft()));
  const second = await ok(claim(s.t, s.other, "review2"));
  expect(second.feedback).toBe("Cover the bug.");
  expect((second.run as Json).round).toBe(2);
});
