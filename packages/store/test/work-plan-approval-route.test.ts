/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Who sees a Request's plan: a draft under `plan_approval` auto waits for the
// plan review and is never accepted by the planner; under `person` it waits
// for a person and is not listed for review; a Request that waits for approval
// is neither planned nor reviewed until a person approves it.

import { expect, test } from "bun:test";
import { setProjectSetting } from "../src/project/settings.ts";
import { workRequest } from "../src/project/work.ts";
import { workApproveRequest } from "../src/project/work-issues.ts";
import { workPlanReviewPending } from "../src/project/work-plan-review.ts";
import { workShapePending } from "../src/project/work-shape.ts";
import { workShapeClaim } from "../src/project/work-shape-attempts.ts";
import { workShapeEnd } from "../src/project/work-shape-outcome.ts";
import { lineIn } from "./board-support.ts";
import type { World } from "./resubmit-support.ts";
import { by, digest, draft, type Who, world } from "./work-plan-review-support.ts";

test("a draft under global auto stays in Shaping for review; project person lists it for nobody", () => {
  const { w, planner } = world();
  draft(w, "RA", planner);
  // Nothing the draft's end leaves accepts the plan: no Tickets, nothing accepted.
  const r = workRequest(w.db, "RA");
  expect([r?.state, r?.accepted_spec_rev]).toEqual(["shaping", null]);
  expect(workPlanReviewPending(w.db).map((x) => x.id)).toEqual(["RA"]);
  expect(workShapePending(w.db)).toEqual([]);

  // The project override of person over the global auto: a person decides, no review is offered.
  setProjectSetting(w.db, "plan_approval", "person", "O");
  expect(workPlanReviewPending(w.db)).toEqual([]);
  const still = workRequest(w.db, "RA");
  expect([still?.state, still?.accepted_spec_rev]).toEqual(["shaping", null]);
});

test("a Request that waits for approval is neither planned nor reviewed until a person approves it", () => {
  const { w, planner } = world();
  const id = w.b.request("RP", "c-RP").id;
  w.sql((c) => c.query("UPDATE work_requests SET approval='pending' WHERE id=?1").run(id));
  expect(workShapePending(w.db)).toEqual([]);
  expect(workPlanReviewPending(w.db)).toEqual([]);

  // Even a draft that somehow exists is not reviewed while the approval is pending.
  draft(w, "RQ", planner);
  w.sql((c) => c.query("UPDATE work_requests SET approval='pending' WHERE id='RQ'").run());
  expect(workPlanReviewPending(w.db)).toEqual([]);

  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  const [now, line] = w.b.tick();
  const post = lineIn(r.chat_id, line, line, now);
  const approved = workApproveRequest(
    w.db,
    id,
    r.rev,
    { actor: "O", role: null, now },
    { ...post, msg: { ...post.msg, sender_id: "O" } },
  );
  expect(approved.approval).toBe("approved");
  expect(workShapePending(w.db).map((x) => x.id)).toEqual([id]);
});

const PROFILES = '[{"name":"web","rev":1,"sha256":"abc"}]';
const PLAN = JSON.stringify([
  { title: "Page", text: "One page.", criteria: ["opens"], profile: "web", blocked_by: [] },
]);

/** A coordinator that may shape in every chat. */
function coordinator(w: World): Who {
  const who = w.who("PLN", "coordinator", "codex", 3);
  w.sql((c) => {
    for (const cap of ["post", "broadcast"])
      c.query(
        "INSERT OR IGNORE INTO capabilities(principal_id,capability,granted_by,granted_at) VALUES ('PLN',?1,'O',1)",
      ).run(cap);
  });
  return who;
}

/** Claim Request `id` to shape and end the Shape Run with a draft, as the coordinator does. */
function shapeToDraft(w: World, who: Who, id: string, n: string): void {
  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  const [now, line] = w.b.tick();
  const claimed = workShapeClaim(
    w.db,
    id,
    r.rev,
    by(who.agent),
    {
      machine: null,
      provider: null,
      id: `SR-${n}`,
      key: `sk-${n}`,
      digest: digest(n),
      session: who.session,
      binding: { repo: "app", url: "/srv/app.git", base: "main", profiles: PROFILES },
      contained: false,
    },
    lineIn(r.chat_id, line, r.thread_id, now),
  );
  if (claimed === null) throw new Error("the Request was not offered for shaping");
  workShapeEnd(
    w.db,
    `SR-${n}`,
    claimed.run.request_rev,
    by(who.agent),
    {
      answers: [],
      key: `ek-${n}`,
      digest: digest(`e${n}`),
      session: who.session,
      post: null,
      max: 4096,
    },
    { kind: "draft", base: "b".repeat(40), spec: "Goal: one page.", plan: PLAN },
  );
}

test("a draft that ends under project person waits for a person and is never listed for review", () => {
  const { w } = world();
  const who = coordinator(w);
  setProjectSetting(w.db, "plan_approval", "person", "O");
  w.b.request("RS", "c-RS");
  shapeToDraft(w, who, "RS", "a");
  const r = workRequest(w.db, "RS");
  expect([r?.state, r?.accepted_spec_rev]).toEqual(["shaping", null]);
  expect(workPlanReviewPending(w.db)).toEqual([]);
  expect(workShapePending(w.db)).toEqual([]);

  // Under global auto, a draft that ends the same way is listed for review.
  setProjectSetting(w.db, "plan_approval", "auto", "O");
  expect(workPlanReviewPending(w.db).map((x) => x.id)).toEqual(["RS"]);
});

test("a Request approved by a person is shaped normally and its draft goes to the review", () => {
  const { w } = world();
  const who = coordinator(w);
  const id = w.b.request("RT", "c-RT").id;
  w.sql((c) => c.query("UPDATE work_requests SET approval='pending' WHERE id=?1").run(id));
  expect(workShapePending(w.db)).toEqual([]);
  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  const [now, line] = w.b.tick();
  const post = lineIn(r.chat_id, line, line, now);
  workApproveRequest(
    w.db,
    id,
    r.rev,
    { actor: "O", role: null, now },
    { ...post, msg: { ...post.msg, sender_id: "O" } },
  );
  expect(workShapePending(w.db).map((x) => x.id)).toEqual([id]);
  shapeToDraft(w, who, id, "b");
  const after = workRequest(w.db, id);
  expect([after?.state, after?.accepted_spec_rev]).toEqual(["shaping", null]);
  expect(workPlanReviewPending(w.db).map((x) => x.id)).toEqual([id]);
});
