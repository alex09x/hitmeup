/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A review's findings say whether they block: only a blocking one returns
// the Ticket; nonblocking ones go to the Request's follow-up Ticket once,
// and a verdict without the flag reads as before.

import { expect, test } from "bun:test";
import { get, post, send } from "./board.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim } from "./runs.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const at = { path: "index.html", line: 2 };
const RACE = { ...at, text: "A rare race on a double submit.", kind: "defect", blocking: false };
const TIP = { ...at, line: 3, text: "Name the constant.", blocking: false };
const CRASH = { ...at, text: "The page crashes on load.", kind: "defect", blocking: true };

/** A built site#1 reviewed as `outcome` with `findings`: the end body and the hand-off. */
async function reviewed(t: Team, outcome: string, findings: Json[]) {
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const h = await ok(claim(t, rev, "review", list));
  const v = verdict(h, "verdict", outcome);
  ((v.review as Json).verdict as Json).findings = findings;
  return { h, v, rev };
}

const followUp = (t: Team) => get(t, t.alex, "/requests/site/tickets/2");

test("all criteria met with only nonblocking findings accepts and collects them once", async () => {
  const t = await team();
  const { h, v, rev } = await reviewed(t, "met", [RACE, TIP]);
  expect((await ok(post(t, rev, finish(h), v))).ticket_state).toBe("accepted");
  // A replay of the same end answers as the first and adds nothing.
  expect((await ok(post(t, rev, finish(h), v))).ticket_state).toBe("accepted");
  const f = await followUp(t);
  // followblock#1: the follow-up waits in Backlog until site#1 lands.
  expect(f.state).toBe("backlog");
  const text = String(f.text);
  for (const finding of [RACE, TIP]) {
    const line = `${finding.path}:${finding.line} ${finding.text}`;
    expect(text.split(line).length - 1).toBe(1);
  }
  expect((await get(t, t.alex, "/requests/site/tickets/1")).state).toBe("accepted");
});

test("a blocking finding returns the Ticket even when every criterion is met", async () => {
  const t = await team();
  const { h, v, rev } = await reviewed(t, "met", [RACE, CRASH]);
  expect((await ok(post(t, rev, finish(h), v))).ticket_state).toBe("ready");
  // The nonblocking finding beside it is kept as follow-up work.
  expect(String((await followUp(t)).text)).toContain(RACE.text);
  expect(String((await followUp(t)).text)).not.toContain(CRASH.text);
});

test("an unmet criterion returns the Ticket whatever its findings say", async () => {
  const t = await team();
  const { h, v, rev } = await reviewed(t, "not_met", [TIP]);
  expect((await ok(post(t, rev, finish(h), v))).ticket_state).toBe("ready");
});

test("a verdict without the flag keeps its old reading", async () => {
  // A typed finding blocks, as before.
  const t = await team();
  const typed = { ...at, text: "Old typed finding.", kind: "contract" };
  const { h, v, rev } = await reviewed(t, "met", [typed]);
  expect((await ok(post(t, rev, finish(h), v))).ticket_state).toBe("ready");
  // A plain finding neither blocks nor opens follow-up work, as before.
  const u = await team();
  const plain = await reviewed(u, "met", [{ ...at, text: "Old plain finding." }]);
  const ended = await ok(post(u, plain.rev, finish(plain.h), plain.v));
  expect(ended.ticket_state).toBe("accepted");
  expect((await send(u, "GET", u.alex, "/requests/site/tickets/2", undefined)).status).toBe(404);
});
