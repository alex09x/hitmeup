/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a lead Run over the API: each kind of decision changes the
// Ticket as the store rules say; a stale fence, a changed Ticket or a wrong
// decision is refused.

import { expect, test } from "bun:test";
import { get, post, send } from "./board.ts";
import { leadBoard, leadPart, ticket1 } from "./lead.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

/** A board with a lead Run claimed: the board and the hand-off. */
async function claimed() {
  const t = await team();
  const b = await leadBoard(t);
  await b.open();
  return { t, b, h: await b.claim() };
}

const item = (title: string, extra: Json = {}): Json => ({
  title,
  text: "Do it.",
  criteria: ["It works."],
  profile: "web",
  ...extra,
});

test("rewrite: the Ticket starts again from scratch with the new words", async () => {
  const { t, b, h } = await claimed();
  const out = await b.end(h, {
    kind: "rewrite",
    reason: "The text was unclear.",
    ...item("Write it again"),
  });
  expect(out.ticket).toMatchObject({ name: "site#1", state: "ready", waits: null });
  const tk = await ticket1(t);
  expect(tk).toMatchObject({
    title: "Write it again",
    text: "Do it.",
    state: "ready",
    purpose: "build",
    waits: null,
    candidate: null,
    fix_round: 0,
    failed_reviews: 0,
    escalated: false,
  });
  expect(tk.criteria).toEqual([{ id: "c1", text: "It works." }]);
  const lead = await leadPart(t);
  expect(lead).toMatchObject({ rounds_used: 1 });
  expect(lead.latest).toMatchObject({ kind: "rewrite", reason: "The text was unclear." });
});

test("split: new Tickets in the Request, the original superseded", async () => {
  const { t, b, h } = await claimed();
  const out = await b.end(h, {
    kind: "split",
    reason: "Two jobs in one.",
    tickets: [item("Part one"), item("Part two", { blocked_by: [1] })],
  });
  expect(out.created).toEqual(["site#2", "site#3"]);
  expect((await ticket1(t)).state).toBe("superseded");
  const two = await get(t, t.alex, "/requests/site/tickets/2");
  const three = await get(t, t.alex, "/requests/site/tickets/3");
  expect([two.title, three.title]).toEqual(["Part one", "Part two"]);
  expect((three.blocked_by as Json[]).map((x) => x.name)).toEqual(["site#2"]);
});

test("replan: the Request goes back to Shaping with the reason, the Ticket is superseded", async () => {
  const { t, b, h } = await claimed();
  await b.end(h, { kind: "replan", reason: "The plan misses the login page." });
  expect((await ticket1(t)).state).toBe("superseded");
  const request = await get(t, t.alex, "/requests/site");
  expect(request.state).toBe("shaping");
});

test("close as cancelled: the Ticket is cancelled", async () => {
  const { t, b, h } = await claimed();
  await b.end(h, { kind: "close", reason: "Not needed.", outcome: "cancelled" });
  expect((await ticket1(t)).state).toBe("cancelled");
});

test("close as superseded names the Ticket that replaces it", async () => {
  const { t, b, h } = await claimed();
  await ok(
    post(t, t.alex, "/requests/site/tickets", { title: "The same work", criteria: ["Ok."] }),
  );
  await b.end(h, {
    kind: "close",
    reason: "site#2 already did it.",
    outcome: "superseded",
    replaced_by: "site#2",
  });
  expect((await ticket1(t)).state).toBe("superseded");
});

test("close as superseded without a replacing Ticket is refused as invalid", async () => {
  const { b, h } = await claimed();
  const r = await b.endAs(h, {
    decision: { kind: "close", reason: "Gone.", outcome: "superseded" },
  });
  expect(r.status).toBe(400);
});

test("accept: the candidate the lead saw is accepted with the reason", async () => {
  const { t, b, h } = await claimed();
  const tk = await ticket1(t);
  const candidate = String((h.ticket as Json).candidate);
  expect(candidate).toBe(String(tk.candidate));
  await b.end(h, { kind: "accept", reason: "I ran the tests myself: they pass.", candidate });
  const done = await ticket1(t);
  expect([done.state, done.accepted_candidate]).toEqual(["accepted", candidate]);
  expect(String(done.note)).toContain("ran the tests myself");
});

test("accept of a candidate that is not the one the lead saw is refused", async () => {
  const { t, b, h } = await claimed();
  const r = await b.endAs(h, {
    decision: { kind: "accept", reason: "Fine.", candidate: "not-it" },
  });
  await expectError(r, 410, "work.run_gone");
  expect((await ticket1(t)).state).toBe("review");
});

test("ask: the Ticket waits for a person with the question, its options and the recommendation", async () => {
  const { t, b, h } = await claimed();
  await b.end(h, {
    kind: "ask",
    reason: "Both are fine.",
    question: "Keep the old header?",
    options: ["Keep", "Replace"],
    recommended: 1,
  });
  const tk = await ticket1(t);
  expect([tk.state, tk.waits]).toEqual(["review", "person"]);
  const lead = await leadPart(t);
  expect(lead.question).toMatchObject({
    question: "Keep the old header?",
    options: ["Keep", "Replace"],
    recommended: 1,
  });
});

test("a failure counts as a round and the next one opens", async () => {
  const { t, b, h } = await claimed();
  await ok(b.endAs(h, { failed: "The model gave no decision." }));
  expect(await leadPart(t)).toMatchObject({ rounds_used: 1 });
  expect((await ticket1(t)).waits).toBe("lead");
});

test("an end with a stale fence is refused", async () => {
  const { t, b, h } = await claimed();
  const fence = Number((h.run as Json).fence);
  const r = await b.endAs(h, {
    fence: fence + 1,
    decision: { kind: "close", reason: "Not needed.", outcome: "cancelled" },
  });
  await expectError(r, 410, "work.run_gone");
  expect((await ticket1(t)).state).toBe("review");
});

test("an end after the Ticket changed is refused", async () => {
  const { t, b, h } = await claimed();
  const tk = await ticket1(t);
  // A person edits the Ticket while the lead works: its revision moves on.
  await ok(
    send(t, "PATCH", t.alex, "/requests/site/tickets/1", { title: "Edited", if_rev: tk.rev }),
  );
  const r = await b.endAs(h, {
    decision: { kind: "close", reason: "Not needed.", outcome: "cancelled" },
  });
  await expectError(r, 410, "work.run_gone");
  expect((await ticket1(t)).state).toBe("review");
});

test("an end by another agent, or twice with another key, is refused", async () => {
  const { t, b, h } = await claimed();
  await expectError(
    await b.endAs(h, { decision: { kind: "replan", reason: "x" } }, b.builder),
    410,
    "work.run_gone",
  );
  await b.end(h, { kind: "close", reason: "Not needed.", outcome: "cancelled" });
  await expectError(
    await b.endAs(h, { decision: { kind: "close", reason: "Again.", outcome: "cancelled" } }),
    410,
    "work.run_gone",
  );
  expect((await ticket1(t)).state).toBe("cancelled");
});
