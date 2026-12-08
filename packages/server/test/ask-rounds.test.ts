/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The round limit over two linked projects on one server. After three rounds
// with no plan and no agreement the conversation stops: B's planner does not
// run, nothing more is asked or answered, and both projects show a 'For you'
// item with the thread, each side's position and what to decide. A person of
// A accepts B's answer (the ask ends answered, the Ticket is released, B's
// Request ends) or orders the work (B's planner plans, and cannot ask or
// answer without work again).

import { expect, test } from "bun:test";
import {
  count,
  get,
  inboxCode,
  later,
  passes,
  post,
  SEND,
  sendAsk,
  T1,
  unsent,
} from "./ask-fed.ts";
import { agentsOfB, onePair, shapeClaim } from "./ask-one.ts";
import { report } from "./shape.ts";
import { type Json, ok } from "./team.ts";

type Pair = Awaited<ReturnType<typeof onePair>>;
type Planner = Awaited<ReturnType<typeof agentsOfB>>;

const QUESTION = [{ text: "Which API version?", options: ["v1", "v2"], recommended: 2 }];

/** B's planner claims the Request in its Inbox and ends the Run with `result`. */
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

const waiting = async (t: Pair["a"]): Promise<Json[]> =>
  ((await get(t, t.alex, "/waiting")).items ?? []) as Json[];

/** A asks, B's planner answers without work, A objects: three times over, so the fourth ask stops. */
async function stoppedByAnswers() {
  const pair = await onePair();
  const { a, b } = pair;
  const planner = await agentsOfB(b);
  const ids = [String(((await sendAsk(a, b, "k1")).ask as Json).id)];
  await passes([a, b]);
  for (const n of [1, 2, 3]) {
    const ended = await plans(b, planner, `plan${n}`, { kind: "answer", text: `Answer ${n}.` });
    expect(ended.request_state).toBe("done");
    await passes([a, b]);
    const next = await ok(
      post(a, a.alex, `${T1}/ask`, {
        ...SEND,
        title: "Again",
        text: `Objection ${n}.`,
        project: b.pid,
        idempotency_key: `k${n + 1}`,
        previous: ids.at(-1),
      }),
    );
    ids.push(String((next.ask as Json).id));
    // Asks made in the same millisecond have no order of their own: keep the clock moving.
    later(1000, a, b);
    await passes([a, b]);
  }
  return { ...pair, planner, ids };
}

const chainRounds = (t: Pair["a"]) => count(t, "SELECT rounds AS n FROM work_ask_chains");

test("three rounds of answers and objections stop the conversation on both sides", async () => {
  const { a, b, planner, ids } = await stoppedByAnswers();
  // c3: the same count on both sides, kept under the chain's first ask.
  expect([chainRounds(a), chainRounds(b)]).toEqual([3, 3]);
  expect(count(a, "SELECT count(*) AS n FROM work_ask_chains")).toBe(1);
  expect(count(b, "SELECT count(*) AS n FROM work_ask_chains")).toBe(1);

  // c1: B's planner is not given the fourth Request, and the ask is refused on the chain.
  const code = await inboxCode(b);
  const idle = await ok(
    post(b, planner.planner, "/shape-runs/claim", { key: "x", allowed: planner.list }),
  );
  expect(idle.run).toBeNull();
  expect((await get(b, b.alex, `/requests/${code}`)).state).toBe("inbox");
  await ok(post(a, a.alex, `${T1}/ask/withdraw`, {}));
  const refused = await post(a, a.alex, `${T1}/ask`, {
    ...SEND,
    project: b.pid,
    idempotency_key: "k5",
    previous: ids.at(-1),
  });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(JSON.stringify(await refused.json())).toContain("stopped");
});

test("both projects show the stopped conversation in 'For you'", async () => {
  const { a, b } = await stoppedByAnswers();
  await passes([a, b]);
  const [mine, ...rest] = await waiting(a);
  expect(rest).toEqual([]);
  expect(mine).toMatchObject({ kind: "ticket", name: "site#1" });
  const stop = mine?.stop as Json;
  expect(stop).toMatchObject({
    rounds: 3,
    rounds_max: 3,
    side: "asking",
    asking_project: "shop",
    decide: ["accept", "work"],
    positions: {
      asked: { text: "Answer 3." },
      asking: { text: "Objection 3." },
    },
  });
  expect(((stop.thread as Json[]) ?? []).map((m) => m.body)).toEqual([
    "Answer 1.",
    "Answer 2.",
    "Answer 3.",
  ]);
  expect(JSON.stringify(mine?.do)).toContain("ticket decide site#1 accept");
  expect(JSON.stringify(mine?.do)).toContain("ticket decide site#1 work");

  const [theirs, ...more] = await waiting(b);
  expect(more).toEqual([]);
  expect(theirs).toMatchObject({ kind: "request" });
  expect(theirs?.stop).toMatchObject({
    rounds: 3,
    side: "asked",
    decide: [],
    positions: { asked: { text: "Answer 3." }, asking: { text: "Objection 3." } },
  });
});

test("accepting B's answer ends the chain: the ask is answered, the Ticket is Ready, B's Request ends", async () => {
  const { a, b } = await stoppedByAnswers();
  const code = await inboxCode(b);
  const shown = await ok(post(a, a.alex, `${T1}/ask/decide`, { decision: "accept" }));
  expect(shown.state).toBe("ready");
  expect(shown.ask).toMatchObject({ open: false, outcome: "answered", answer: "Answer 3." });
  await passes([a, b]);
  expect((await get(b, b.alex, `/requests/${code}`)).state).toBe("cancelled");
  expect(await waiting(a)).toEqual([]);
  expect(await waiting(b)).toEqual([]);
  expect(unsent(a) + unsent(b)).toBe(0);
  // Decided once.
  const again = await post(a, a.alex, `${T1}/ask/decide`, { decision: "work" });
  expect(again.status).toBeGreaterThanOrEqual(400);
});

test("three questions and replies stop the conversation; ordering the work makes B's planner plan", async () => {
  const { a, b } = await onePair();
  const planner = await agentsOfB(b);
  await sendAsk(a, b, "k1");
  await passes([a, b]);
  const code = await inboxCode(b);
  for (const n of [1, 2, 3]) {
    const asked = await plans(b, planner, `q${n}`, { kind: "questions", questions: QUESTION });
    expect(asked.shape).toBe("asking");
    await passes([a, b]);
    await ok(post(a, a.alex, `${T1}/ask/thread`, { body: `Reply ${n}.` }));
    await passes([a, b]);
  }
  expect([chainRounds(a), chainRounds(b)]).toEqual([3, 3]);
  // The coordinator of A has no fourth job; B's planner has nothing to shape.
  expect(
    count(a, "SELECT count(*) AS n FROM work_ask_jobs WHERE status IN ('ready','running')"),
  ).toBe(0);
  const idle = await ok(
    post(b, planner.planner, "/shape-runs/claim", { key: "idle", allowed: planner.list }),
  );
  expect(idle.run).toBeNull();
  expect(((await waiting(a))[0]?.stop as Json).positions).toMatchObject({
    asking: { text: "Reply 3." },
  });
  expect((await waiting(b))[0]?.stop).toMatchObject({ rounds: 3, side: "asked" });
  // B only asked: its question is shown as a question, it has no position to accept.
  const seen = (await waiting(a))[0];
  const asked3 = ((seen?.stop as Json).positions as Json).asked as Json;
  expect(asked3.text).toBe("");
  expect(String(asked3.question)).toContain("Which API version?");
  expect((seen?.stop as Json).decide).toEqual(["work"]);
  expect(JSON.stringify(seen?.do)).not.toContain("decide site#1 accept");
  const refusedAccept = await post(a, a.alex, `${T1}/ask/decide`, { decision: "accept" });
  expect(refusedAccept.status).toBeGreaterThanOrEqual(400);
  expect(await waiting(a)).toHaveLength(1);

  // c2: A orders the work; the items go, B's planner is told to plan.
  const ordered = await ok(post(a, a.alex, `${T1}/ask/decide`, { decision: "work" }));
  expect(ordered.ask).toMatchObject({ open: true, outcome: null });
  await passes([a, b]);
  expect(await waiting(a)).toEqual([]);
  expect(await waiting(b)).toEqual([]);
  const claimed = await shapeClaim(b, planner.planner, "plan", planner.list);
  expect(claimed.ask).toMatchObject({ direction: "in", rounds: 3, must_plan: true });
  const run = claimed.run as Json;
  const end = (result: Json, key: string) =>
    ok(
      post(b, planner.planner, `/shape-runs/${String(run.id)}/end`, {
        ...report(result),
        key,
        fence: run.fence,
      }),
    );
  // It cannot ask again, and it cannot answer without work: both Runs fail with the reason.
  const asked = await end({ kind: "questions", questions: QUESTION }, "e1");
  expect(String(asked.why)).toContain("stopped");
  expect((await get(b, b.alex, `/requests/${code}/thread`)).messages).toHaveLength(6);
  const answered = await plans(b, planner, "plan2", { kind: "answer", text: "Nothing to do." });
  expect(String(answered.why)).toContain("stopped");
  expect((await get(b, b.alex, `/requests/${code}`)).state).toBe("shaping");
  // It plans.
  const drafted = await plans(b, planner, "plan3", {
    kind: "draft",
    spec: "Add the v2 route.",
    assumptions: [],
    tickets: [{ title: "Add it", criteria: ["It answers."], profile: "web" }],
  });
  expect(drafted.shape).toBe("draft");
});
