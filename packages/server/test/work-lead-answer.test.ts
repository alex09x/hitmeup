/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead part of the Ticket view and the person's answer to the lead's question.

import { expect, test } from "bun:test";
import { post } from "./board.ts";
import { leadBoard, leadPart, ticket1 } from "./lead.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

const ask = {
  kind: "ask",
  reason: "Both plans fit the criteria.",
  question: "Which plan?",
  options: ["Plan A", "Plan B", "Plan C"],
  recommended: 2,
};
const answerPath = "/requests/site/tickets/1/lead/answer";

/** A board where the lead asked its question. */
async function asked() {
  const t = await team();
  const b = await leadBoard(t);
  await b.open();
  await b.end(await b.claim(), ask);
  return { t, b };
}

test("the Ticket view shows the lead rounds, before and after a decision", async () => {
  const t = await team();
  const b = await leadBoard(t);
  expect(await leadPart(t)).toEqual({
    rounds_used: 0,
    rounds_max: 2,
    latest: null,
    question: null,
  });
  await b.open();
  expect(await leadPart(t)).toMatchObject({ rounds_used: 0, latest: null, question: null });
  expect((await ticket1(t)).waits).toBe("lead");
  await b.end(await b.claim(), ask);
  const lead = await leadPart(t);
  expect(lead).toMatchObject({ rounds_used: 1, rounds_max: 2 });
  expect(lead.latest).toMatchObject({
    round: 1,
    kind: "ask",
    reason: "Both plans fit the criteria.",
  });
  expect(lead.question).toMatchObject({
    question: "Which plan?",
    options: ["Plan A", "Plan B", "Plan C"],
    recommended: 2,
  });
});

test("a person answers the question: the answer is journaled and the next round opens", async () => {
  const { t, b } = await asked();
  const tk = await ticket1(t);
  expect(tk.waits).toBe("person");
  const out = await ok(
    post(t, t.alex, answerPath, { option: 3, text: "C, as it is smaller.", if_rev: tk.rev }),
  );
  expect(out.waits).toBe("lead");
  const lead = out.lead as Json;
  expect(lead.question).toBeNull();
  const entry = ((out.log ?? []) as Json[]).find((e) => e.op === "lead_answer");
  expect(String(entry?.note)).toContain("Option 3: Plan C");
  expect(String(entry?.note)).toContain("C, as it is smaller.");
  // The next lead round reads the answer.
  const h = await b.claim();
  expect(h.round).toBe(2);
  expect((h.earlier as Json[])[0]?.answer).toEqual({ option: 3, text: "C, as it is smaller." });
});

test("an answer needs a person, an open question and an option of the list", async () => {
  const { t, b } = await asked();
  await expectError(await post(t, b.boss, answerPath, { option: 1 }), 403, "scope.forbidden");
  const bad = await post(t, t.alex, answerPath, { option: 4 });
  expect(bad.status).toBe(422);
  expect((await post(t, t.alex, answerPath, { option: 0 })).status).toBe(400);
  expect((await ticket1(t)).waits).toBe("person");
  await ok(post(t, t.alex, answerPath, { option: 1 }));
  // The question was answered: a second answer has nothing to answer.
  expect((await post(t, t.alex, answerPath, { option: 1 })).status).toBe(422);
});

test("an answer on a stale revision is refused", async () => {
  const { t } = await asked();
  const tk = await ticket1(t);
  const r = await post(t, t.alex, answerPath, { option: 1, if_rev: Number(tk.rev) + 5 });
  expect(r.status).toBe(409);
});

test("at the round limit the answer is kept and the Ticket waits for a person with the summary", async () => {
  const t = await team();
  const b = await leadBoard(t);
  await b.open();
  await b.end(await b.claim(), ask);
  await ok(post(t, t.alex, answerPath, { option: 1 }));
  await b.end(await b.claim(), ask);
  expect(await leadPart(t)).toMatchObject({ rounds_used: 2, rounds_max: 2 });
  const out = await ok(post(t, t.alex, answerPath, { option: 2 }));
  expect(out.waits).toBe("person");
  expect(String(out.note)).toContain("2 of 2 rounds");
  expect((out.lead as Json).question).toBeNull();
});
