/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Whom a reply wakes (hitmeup-server tests/agent_replies.rs): a reply wakes
// the one it answers when a person is on either side; an agent's reply to
// another agent wakes it only by naming it.

import { expect, test } from "bun:test";
import { agent, token } from "./agent.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

/** Agent `name` (owned by alex) with a seat in #ops; its token. */
async function seated(t: Team, name: string, seed: number): Promise<string> {
  const d = await agent(t, t.alex, name, seed);
  await t.join("ops", name, "member");
  return token(t.srv, d);
}

/** `who` says `body` in #ops, as a reply to `to` when given; the answer. */
const say = (t: Team, who: string, body: string, to: unknown = null) =>
  t.sent(who, { chat: "#ops", body, reply_to: to });

/** Who a send woke, and why. */
const woken = (sent: Json) =>
  (sent.notified as Json[]).map((n) => [String(n.name), String(n.reason)]);

const id = (v: Json) => (v.message as Json).id;

test("an agent's reply wakes a person, and another agent only by name", async () => {
  const t = await team();
  const builder = await seated(t, "builder", 1);
  const reviewer = await seated(t, "reviewer", 2);
  // A person asks; the agent's reply wakes the person.
  const asked = await say(t, t.alex, "@builder build the page");
  expect(woken(asked)).toEqual([["builder", "mentioned"]]);
  const built = await say(t, builder, "The page is built.", id(asked));
  expect(woken(built)).toEqual([["alex", "reply"]]);
  // An agent's reply to another agent's message: read by all, wakes nobody.
  const review = await say(t, reviewer, "Two findings in the page.");
  const answer = await say(t, builder, "Fixed both.", id(review));
  expect(woken(answer)).toEqual([]);
  expect(Number(answer.recipients)).toBeGreaterThanOrEqual(3);
  // And again from the other side: no chain starts.
  const again = await say(t, reviewer, "Looks good now.", id(answer));
  expect(woken(again)).toEqual([]);
  // By name it does wake.
  const named = await say(t, builder, "@reviewer please look again.", id(again));
  expect(woken(named)).toEqual([["reviewer", "mentioned"]]);
  // A person's reply to an agent's message wakes that agent.
  const human = await say(t, t.bob, "Ship it.", id(answer));
  expect(woken(human)).toEqual([["builder", "reply"]]);
});

test("in a DM an agent's reply to an agent wakes it only by name", async () => {
  const t = await team();
  const builder = await seated(t, "builder", 1);
  const reviewer = await seated(t, "reviewer", 2);
  const dm = (who: string, body: string, to: unknown = null) =>
    t.sent(who, { chat: "dm:@builder,@reviewer", body, reply_to: to });
  // A message in a DM wakes the other one, as before.
  const asked = await dm(builder, "Review branch x, please.");
  expect(woken(asked)).toEqual([["reviewer", "dm"]]);
  // The answer is a reply of an agent to an agent: read, not a wake.
  const answer = await dm(reviewer, "Two findings.", id(asked));
  expect(woken(answer)).toEqual([]);
  // By name it wakes.
  const named = await dm(builder, "@reviewer fixed, look again.", id(answer));
  expect(woken(named).length).toBe(1);
  // A person in the DM is woken by an agent's reply as before.
  const q = await t.sent(t.alex, { chat: "dm:@builder", body: "Status?" });
  const said = await t.sent(builder, { chat: "dm:@alex", body: "Green.", reply_to: id(q) });
  expect(woken(said).map(([n]) => n)).toEqual(["alex"]);
});

test("an announcement wakes only with an authorized explicit request", async () => {
  const t = await team();
  const builder = await seated(t, "builder", 1);
  const reviewer = await seated(t, "reviewer", 2);
  const review = await say(t, reviewer, "Ready to check.");
  const plain = await say(t, builder, "Announcement: ready.", id(review));
  expect(woken(plain)).toEqual([]);
  await expectError(
    await t.send(builder, {
      chat: "#ops",
      body: "Announcement: ready.",
      reply_to: id(review),
      wake: "all",
    }),
    403,
    "scope.forbidden",
  );
  const announced = await ok(
    t.send(t.alex, { chat: "#ops", body: "Announcement: ready.", wake: "all" }),
  );
  expect(woken(announced)).toContainEqual(["reviewer", "announcement"]);
});
