/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The ready hint and plan reviews. An open lead round (plan-leads/claim) is
// the coordinator's work while its draft is takable; a draft that waits for a
// plan review (plan-reviews/claim) is the reviewer's. Each is none once
// claimed, again when the claim's lease ran out, and none in a group where
// the role may not act.

import { expect, test } from "bun:test";
import { setProjectSetting } from "../src/project/settings.ts";
import { workPlanLeadClaim } from "../src/project/work-plan-lead-run.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL } from "./board-support.ts";
import {
  by,
  claim,
  digest,
  draft,
  redraft,
  review,
  type Who,
  world,
} from "./work-plan-review-support.ts";

type World = ReturnType<typeof world>["w"];

const hint = (w: World, role: WorkerGrant["role"], who: Who, chat = ALL, now = 1000) =>
  workerReadyHint(
    w.db,
    chat,
    "app",
    { role, agent_id: who.agent, device_id: who.device, label: role, family: who.family },
    now,
  );

/** Request RA whose plan was returned up to the limit: its lead round is open. A coordinator LEAD. */
function atLimit() {
  const s = world();
  const { w, planner, reviewer } = s;
  const other = w.who("REV2", "reviewer", "claude", 6);
  const lead = w.who("LEAD", "coordinator", "claude", 7);
  setProjectSetting(w.db, "plan_review_rounds", 2, "O");
  draft(w, "RA", planner);
  review(w, "RA", "P1", reviewer, { kind: "return", remarks: "Add a check." });
  redraft(w, "RA");
  review(w, "RA", "P2", other, { kind: "return", remarks: "Still no check." });
  redraft(w, "RA");
  const id =
    w.sql((c) =>
      c
        .query<{ id: string }, []>(
          "SELECT id FROM work_plan_reviews WHERE input='lead' AND state='open'",
        )
        .get(),
    )?.id ?? "";
  return { ...s, lead, id };
}

test("an open lead round is the coordinator's work until the lead claims it", () => {
  const { w, lead, id } = atLimit();
  expect(id).not.toBe("");
  expect(hint(w, "coordinator", lead)).toBe(id);
  const got = workPlanLeadClaim(w.db, id, by(lead.agent), {
    id: "k",
    key: "k",
    digest: digest("k"),
    session: lead.session,
  });
  expect(got).not.toBeNull();
  expect(hint(w, "coordinator", lead)).toBeNull();
  // The claim's lease ran out: the next claim takes the round again.
  expect(hint(w, "coordinator", lead, ALL, 10 ** 13)).toBe(id);
});

test("a lead round whose draft is not takable, or of a group the lead has no seat in, is none", () => {
  const { w, lead, id } = atLimit();
  expect(hint(w, "coordinator", lead)).toBe(id);
  w.b.group("G2");
  w.sql((c) => c.run("UPDATE work_requests SET chat_id='G2' WHERE id='RA'"));
  expect(hint(w, "coordinator", lead, "G2")).toBeNull();
  w.sql((c) => c.run("UPDATE work_requests SET chat_id='P1' WHERE id='RA'"));
  // Plans approved by a person: the round is not takable.
  setProjectSetting(w.db, "plan_approval", "person", "O");
  expect(hint(w, "coordinator", lead)).toBeNull();
});

test("gap closed: a draft waiting for a plan review is the reviewer's work (plan-reviews/claim)", () => {
  const { w, planner, reviewer } = world();
  expect(hint(w, "reviewer", reviewer)).toBeNull();
  draft(w, "RA", planner);
  expect(hint(w, "reviewer", reviewer)).toBe("RA");
  claim(w, "RA", "PR1", reviewer);
  expect(hint(w, "reviewer", reviewer)).toBeNull();
  // The review's lease ran out: the draft waits for a review again.
  expect(hint(w, "reviewer", reviewer, ALL, 10 ** 13)).toBe("RA");
});

test("a draft of a group the reviewer has no seat in is no work for it", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  w.b.group("G2");
  w.sql((c) => c.run("UPDATE work_requests SET chat_id='G2' WHERE id='RA'"));
  expect(hint(w, "reviewer", reviewer, "G2")).toBeNull();
  expect(hint(w, "reviewer", reviewer)).toBeNull();
});
