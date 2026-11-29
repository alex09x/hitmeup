/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A cancel reaches the pages that are open on the work stream: the stream
// names the Request and each of its Tickets, and a read after it shows the
// board, the Request page and a Ticket page as cancelled (or the cancel as
// pending), with no reload.

import { expect, test } from "bun:test";
import { get, post, reqMove, ticket } from "./board.ts";
import { open } from "./feed.ts";
import { accepted, intent, queueDevice, step, take } from "./queue.ts";
import { allowed, ready, runner } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

type Stream = Awaited<ReturnType<typeof open>>;

/** The objects named by every work frame that comes within a quiet moment. */
async function told(s: Stream): Promise<Json[]> {
  const seen: Json[] = [];
  for (let f = await s.frame(5000); f !== null; f = await s.frame(300)) {
    if (f[0] === "work") seen.push(...((f[1].objects as Json[]) ?? []));
  }
  return seen;
}

const states = (objects: Json[]) =>
  objects.map((o) => `${String(o.kind)}:${String(o.name)}:${String(o.state)}`).sort();

test("a cancel with a note tells the open pages, which then read it as cancelled", async () => {
  const t = await team();
  allowed(await ready(t));
  await ticket(t, {
    title: "Second",
    criteria: ["it opens"],
    profile: "web",
    blocked_by: ["site#1"],
  });
  const s = await open(t.srv, t.accounts[0] ?? "");
  await s.drain(300);
  const rev = (await get(t, t.alex, "/requests/site")).rev;
  expect((await get(t, t.alex, "/requests/site/tickets/2")).state).toBe("backlog");
  // The button's move: to cancelled, with the reason as the note.
  const move = { to: "cancelled", note: "Not needed", if_rev: rev };
  expect((await ok(post(t, t.alex, "/requests/site/move", move))).state).toBe("cancelled");
  expect(states(await told(s))).toEqual([
    "request:site:cancelled",
    "ticket:site#1:cancelled",
    "ticket:site#2:cancelled",
  ]);
  const request = await get(t, t.alex, "/requests/site");
  const flags = [request.state, request.cancel_pending, request.may_cancel];
  expect(flags).toEqual(["cancelled", false, false]);
  for (const n of [1, 2]) {
    expect((await get(t, t.alex, `/requests/site/tickets/${n}`)).state).toBe("cancelled");
  }
  const board = (await get(t, t.alex, "/board")).requests as Json[];
  const site = board.find((r) => r.code === "site") as Json;
  expect([site.state, (site.tickets as Json[]).map((x) => x.state)]).toEqual([
    "cancelled",
    ["cancelled", "cancelled"],
  ]);
});

test("a cancel from the CLI move reaches the stream the same way", async () => {
  const t = await team();
  allowed(await ready(t));
  const s = await open(t.srv, t.accounts[0] ?? "");
  await s.drain(300);
  await ok(reqMove(t, t.alex, "site", "cancelled"));
  expect(states(await told(s))).toEqual(["request:site:cancelled", "ticket:site#1:cancelled"]);
  expect((await get(t, t.alex, "/requests/site/tickets/1")).state).toBe("cancelled");
});

test("a cancel that stays pending tells the open pages, and the Request reads it as pending", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, a, "take"))).entry as Json;
  await ok(step(t, a, q, "intent", intent("a", "b", 0)));
  const s = await open(t.srv, t.accounts[0] ?? "");
  await s.drain(300);
  const r = await ok(reqMove(t, t.alex, "site", "cancelled"));
  expect([r.state, r.cancel_pending]).toEqual(["building", true]);
  const objects = await told(s);
  expect(states(objects)).toContain("request:site:building");
  const now = await get(t, t.alex, "/requests/site");
  expect([now.state, now.cancel_pending, now.may_cancel]).toEqual(["building", true, false]);
  expect(objects.some((o) => o.kind === "request" && o.rev === now.rev)).toBe(true);
  // The Ticket in the Queue is not cancelled yet.
  expect((await get(t, t.alex, "/requests/site/tickets/1")).state).not.toBe("cancelled");
});
