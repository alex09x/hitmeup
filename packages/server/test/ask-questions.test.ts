/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The questions of B's planner on a Request that came by an ask go to the ask
// thread, on both sides, and open no question round for a person of B. A reply
// of A in the thread returns the Request to shaping, and the planner's next
// Run is handed the reply and the thread. A Request with no origin keeps the
// question round for a person.

import { expect, test } from "bun:test";
import { get, inboxCode, passes, post, said, sendAsk, T1 } from "./ask-fed.ts";
import { agentsOfB, onePair, shapeClaim } from "./ask-one.ts";
import { get as boardGet, site } from "./board.ts";
import { allowed, webProfile } from "./runs.ts";
import { coordinator, finish, report, ask as shapeAsk } from "./shape.ts";
import { type Json, ok, team } from "./team.ts";

const QUESTIONS = [
  { text: "Which API version?", options: ["v1", "v2"], recommended: 2 },
  { text: "Keep the old route?", options: ["yes", "no"], recommended: 1 },
];
const ASKED =
  "1. Which API version?\n   a) v1\n   b) v2 (recommended)\n2. Keep the old route?\n   a) yes (recommended)\n   b) no";

test("the planner's questions go to the thread, a reply brings the Request back to shaping", async () => {
  const { a, b } = await onePair();
  await sendAsk(a, b, "k1");
  await passes([a, b]);
  const code = await inboxCode(b);
  const { planner, list } = await agentsOfB(b);

  // c1: the questions are a planner message in the thread, seen on both sides.
  const run = await shapeClaim(b, planner, "plan", list);
  const r = run.run as Json;
  const end = await ok(
    post(b, planner, `/shape-runs/${String(r.id)}/end`, {
      ...report({ kind: "questions", questions: QUESTIONS }),
      key: "end",
      fence: r.fence,
    }),
  );
  expect(end.shape).toBe("asking");
  expect(end.request_state).toBe("shaping");
  await passes([a, b]);
  const asked = [ASKED, "planner", "shopb", 1];
  const seenB = said(await get(b, b.alex, `/requests/${code}/thread`));
  expect(seenB).toEqual([asked]);
  const seenA = said(await get(a, a.alex, `${T1}/ask/thread`));
  expect(seenA).toEqual([asked]);

  // No question round for a person of B: the shape is not 'questions', and answering is refused.
  const shown = await get(b, b.alex, `/requests/${code}`);
  expect((shown.shape as Json).status).toBe("asking");
  expect((shown.shape as Json).questions).toBeNull();
  const refused = await post(b, b.alex, `/requests/${code}/answer`, {
    if_rev: shown.rev,
    round: 1,
    recommended: true,
  });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  // The planner has nothing to shape while it waits.
  expect((await post(b, planner, "/shape-runs/claim", { key: "idle", allowed: list })).status).toBe(
    200,
  );
  const idle = await get(b, b.alex, `/requests/${code}`);
  expect((idle.shape as Json).status).toBe("asking");

  // c2: A's human replies in the thread; B is ready to shape again, with the reply and the thread.
  await ok(post(a, a.alex, `${T1}/ask/thread`, { body: "v2, and drop the old route." }));
  await passes([a, b]);
  const back = await get(b, b.alex, `/requests/${code}`);
  expect(back.state).toBe("shaping");
  expect((back.shape as Json).status).toBe("ready");
  const again = await shapeClaim(b, planner, "plan2", list);
  expect((again.shape as Json).reply).toBe("v2, and drop the old route.");
  const thread = (again.ask as Json).thread as Json[];
  expect(thread.map((m) => [m.text, m.author_project])).toEqual([
    [ASKED, "shopb"],
    ["v2, and drop the old route.", "shop"],
  ]);

  // The re-shaped Request carries on to a draft and the reply is spent.
  const r2 = again.run as Json;
  const drafted = await ok(
    post(b, planner, `/shape-runs/${String(r2.id)}/end`, {
      ...report({
        kind: "draft",
        spec: "Add the v2 route.",
        assumptions: [],
        tickets: [{ title: "Add it", criteria: ["It answers."], profile: "web" }],
      }),
      key: "end2",
      fence: r2.fence,
    }),
  );
  expect(drafted.shape).toBe("draft");
  a.srv.stop();
});

test("a Request without an origin keeps the question round for a person", async () => {
  // c3: the questions are the person's; nothing goes to a thread.
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  const q = await ok(shapeAsk(t, c, "shape1", list));
  const ended = await ok(
    finish(t, c, q, "end", report({ kind: "questions", questions: QUESTIONS })),
  );
  expect(ended.shape).toBe("questions");
  const r = await boardGet(t, t.alex, "/requests/site");
  expect((r.shape as Json).status).toBe("questions");
});
