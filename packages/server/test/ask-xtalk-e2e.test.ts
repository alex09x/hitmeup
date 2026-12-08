/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// End to end for xtalk part 2, on two linked projects on ONE server, with
// canned agent replies only (no real agent): a Run in A ends with an ask; B's
// planner answers without work; B's planner asks and A's coordinator answers,
// then B plans; three rounds end in 'For you' on both sides and the human
// decision works.

import { expect, test } from "bun:test";
import { get, inboxCode, passes, post, said, T1, unsent } from "./ask-fed.ts";
import { agentsOfB, device, onePair, runClaim, shapeClaim } from "./ask-one.ts";
import { allowed, tokenOf } from "./runs.ts";
import { report } from "./shape.ts";
import { type Json, ok } from "./team.ts";

type Pair = Awaited<ReturnType<typeof onePair>>;
type Planner = Awaited<ReturnType<typeof agentsOfB>>;

const ASK = { title: "Need an API", text: "Add /v1/x please." };
const QUESTION = [{ text: "Which API version?", options: ["v1", "v2"], recommended: 2 }];
const QUESTION_TEXT = "1. Which API version?\n   a) v1\n   b) v2 (recommended)";
const ANSWER = "No work is needed: the v2 route already does this.";

/** A's builder claims site#1 and ends the Run with an ask to B (a canned reply). */
async function runAsks(pair: Pair, key = "run1"): Promise<Json> {
  const { a, b, profile, builderA } = pair;
  const run = (await runClaim(a, builderA, key, allowed(profile))).run as Json;
  const ended = await ok(
    post(a, builderA, `/runs/${String(run.id)}/end`, {
      fence: run.fence,
      key: `end-${key}`,
      ask: { project: b.pid, ...ASK },
    }),
  );
  await passes([a, b]);
  return ended;
}

/** B's planner claims the Request and ends the Run with `result` (a canned reply). */
async function plans(b: Pair["b"], p: Planner, key: string, result: Json): Promise<Json> {
  const run = (await shapeClaim(b, p.planner, key, p.list)).run as Json;
  return ok(
    post(b, p.planner, `/shape-runs/${String(run.id)}/end`, {
      ...report(result),
      key: `end-${key}`,
      fence: run.fence,
    }),
  );
}

/** A's coordinator takes the job of B's question and ends it with the canned `reply`. */
async function coordinates(a: Pair["a"], who: string, reply: string): Promise<Json> {
  const h = await ok(post(a, who, "/ask-jobs/claim", {}));
  const job = h.job as Json;
  expect(job).not.toBeNull();
  return ok(
    post(a, who, "/ask-jobs/end", {
      link: job.link,
      ask: job.ask,
      message: job.message,
      fence: job.fence,
      reply,
    }),
  );
}

const waiting = async (t: Pair["a"]): Promise<Json[]> =>
  ((await get(t, t.alex, "/waiting")).items ?? []) as Json[];

test("a Run in A ends with an ask and B gets a Request", async () => {
  const pair = await onePair();
  const { a, b } = pair;
  const ended = await runAsks(pair);
  // The Run is no failure; the Ticket waits for the ask.
  expect((ended.run as Json).state).toBe("done");
  expect(ended.ticket_state).toBe("backlog");
  const t = await get(a, a.alex, T1);
  expect(t.ask).toMatchObject({ open: true, id: (ended.run as Json).id });
  // B's Inbox has the Request, marked as coming from A.
  const code = await inboxCode(b);
  const request = await get(b, b.alex, `/requests/${code}`);
  expect(request.title).toBe(ASK.title);
  expect(request.origin).toMatchObject({ project: "shop", ticket: { name: "site#1" } });
  expect(unsent(a) + unsent(b)).toBe(0);
  a.srv.stop();
});

test("B's planner answers without work: A gets 'answered', and the next Run is told", async () => {
  const pair = await onePair();
  const { a, b, profile, builderA } = pair;
  await runAsks(pair);
  const code = await inboxCode(b);
  const planner = await agentsOfB(b);
  const end = await plans(b, planner, "plan", { kind: "answer", text: ANSWER });
  expect(end.request_state).toBe("done");
  await passes([a, b]);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ open: false, outcome: "answered", answer: ANSWER });
  expect(said(await get(b, b.alex, `/requests/${code}/thread`))).toEqual([
    [ANSWER, "planner", "shopb", 1],
  ]);
  const next = await runClaim(a, builderA, "next", allowed(profile));
  expect(next.ask).toMatchObject({ direction: "out", outcome: "answered", answer: ANSWER });
  expect(((next.ask as Json).thread as Json[]).map((m) => m.text)).toEqual([ANSWER]);
  a.srv.stop();
});

test("B's planner asks, A's coordinator answers, B shapes again and makes a plan", async () => {
  const pair = await onePair();
  const { a, b } = pair;
  const coordinator = await tokenOf(a, await device(a, "coord", ["coordinator"], 31));
  await runAsks(pair);
  const code = await inboxCode(b);
  const planner = await agentsOfB(b);
  const asked = await plans(b, planner, "q1", { kind: "questions", questions: QUESTION });
  expect(asked.shape).toBe("asking");
  await passes([a, b]);
  // The question went to A's thread, not to a human of B; A's coordinator answers it.
  expect(((await get(a, a.alex, `${T1}/ask/thread`)).messages as Json[]).length).toBe(1);
  const done = await coordinates(a, coordinator, "v2, and drop the old route.");
  expect(done.status).toBe("done");
  await passes([a, b]);
  expect(((await get(b, b.alex, `/requests/${code}`)).shape as Json).status).toBe("ready");
  // B's planner is told the whole thread and plans.
  const again = await shapeClaim(b, planner.planner, "plan", planner.list);
  expect(((again.ask as Json).thread as Json[]).map((m) => m.text)).toEqual([
    QUESTION_TEXT,
    "v2, and drop the old route.",
  ]);
  const run = again.run as Json;
  const drafted = await ok(
    post(b, planner.planner, `/shape-runs/${String(run.id)}/end`, {
      ...report({
        kind: "draft",
        spec: "Add the v2 route.",
        assumptions: [],
        tickets: [{ title: "Add it", criteria: ["It answers."], profile: "web" }],
      }),
      key: "end-plan",
      fence: run.fence,
    }),
  );
  expect(drafted.shape).toBe("draft");
  a.srv.stop();
});

test("three rounds end in 'For you' on both sides, and the human decision works", async () => {
  const pair = await onePair();
  const { a, b } = pair;
  const coordinator = await tokenOf(a, await device(a, "coord", ["coordinator"], 31));
  await runAsks(pair);
  const planner = await agentsOfB(b);
  for (const n of [1, 2, 3]) {
    await plans(b, planner, `q${n}`, { kind: "questions", questions: QUESTION });
    await passes([a, b]);
    await coordinates(a, coordinator, `Reply ${n}.`);
    await passes([a, b]);
  }
  // Both sides show the stopped conversation with each side's position.
  const [mine, ...rest] = await waiting(a);
  expect(rest).toEqual([]);
  expect(mine?.stop).toMatchObject({
    rounds: 3,
    side: "asking",
    positions: { asking: { text: "Reply 3." } },
  });
  expect((mine?.stop as Json).decide).toEqual(["work"]);
  const [theirs, ...more] = await waiting(b);
  expect(more).toEqual([]);
  expect(theirs?.stop).toMatchObject({ rounds: 3, side: "asked" });
  // B's planner has nothing to shape while it waits.
  const idle = await ok(
    post(b, planner.planner, "/shape-runs/claim", { key: "idle", allowed: planner.list }),
  );
  expect(idle.run).toBeNull();

  // A orders the work: the items go, and B's planner is told to plan.
  await ok(post(a, a.alex, `${T1}/ask/decide`, { decision: "work" }));
  await passes([a, b]);
  expect(await waiting(a)).toEqual([]);
  expect(await waiting(b)).toEqual([]);
  const claimed = await shapeClaim(b, planner.planner, "plan", planner.list);
  expect(claimed.ask).toMatchObject({ direction: "in", rounds: 3, must_plan: true });
  const run = claimed.run as Json;
  const drafted = await ok(
    post(b, planner.planner, `/shape-runs/${String(run.id)}/end`, {
      ...report({
        kind: "draft",
        spec: "Add the v2 route.",
        assumptions: [],
        tickets: [{ title: "Add it", criteria: ["It answers."], profile: "web" }],
      }),
      key: "end-plan",
      fence: run.fence,
    }),
  );
  expect(drafted.shape).toBe("draft");
  a.srv.stop();
});
