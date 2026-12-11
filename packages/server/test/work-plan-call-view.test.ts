/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Request view carries the card kind and the question of a plan review
// only while a person call is open.

import { expect, test } from "bun:test";
import { get, post, send } from "./board.ts";
import { family, reviewer } from "./review.ts";
import { allowed, runnerDevice, tokenOf, webProfile } from "./runs.ts";
import { ask, coordinatorDevice, finish, report } from "./shape.ts";
import { type Json, ok, team } from "./team.ts";

const QUESTION = {
  text: "Which database holds the pages?",
  options: ["SQLite file", "Postgres server", "Plain files"],
  recommended: 1,
  why: "The Request names no storage and the rules do not say.",
};

test("the Request view shows the card kind and the question only while a person call is open", async () => {
  const t = await team();
  const profile = await webProfile(t);
  const link = { github: "https://github.com/Acme/Shop", issues_intake: true, issues_auto: true };
  await ok(send(t, "PUT", t.alex, "/repos/web/link", link));
  const p = await coordinatorDevice(t, "planner", 3);
  await family(t, "planner", p.device_id, "first");
  void (await runnerDevice(t, "builder", 1));
  const planner = await tokenOf(t, p);
  const other = await reviewer(t, "reviewer", 2, "second");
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
  const q = await ok(ask(t, planner, "shape", allowed(profile)));
  const draft = report({
    kind: "draft",
    spec: "Fix the bug.",
    assumptions: ["None."],
    tickets: [{ title: "Fix it", criteria: ["It opens."], profile: "web" }],
  });
  await ok(finish(t, planner, q, "draft", draft));

  const none = await get(t, t.alex, `/requests/${code}`);
  expect([none.card_kind, none.plan_question]).toEqual([null, null]);

  const h = await ok(post(t, other, "/plan-reviews/claim", { key: "review", allowed: [] }));
  const run = h.run as Json;
  await ok(
    post(t, other, `/plan-reviews/${String(run.id)}/end`, {
      fence: run.fence,
      key: "p1",
      review: { kind: "person", question: QUESTION },
    }),
  );
  const open = await get(t, t.alex, `/requests/${code}`);
  expect(open.card_kind).toBe("decision");
  expect(open.plan_question).toEqual(QUESTION);

  const pick = { kind: "pick", if_rev: open.rev, option: 1 };
  await ok(post(t, t.alex, `/requests/${code}/plan-decision`, pick));
  const closed = await get(t, t.alex, `/requests/${code}`);
  expect([closed.card_kind, closed.plan_question]).toEqual([null, null]);
});
