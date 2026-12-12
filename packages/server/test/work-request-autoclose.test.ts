/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Request in Building closes when every Ticket is Done or Superseded and one
// is Done; with every Ticket Superseded it stays open and waits for the lead.

import { expect, test } from "bun:test";
import { get, go, thread, ticket } from "./board.ts";
import { accepted, intent, observed, queueDevice, step, take } from "./queue.ts";
import { allowed, ready, runner } from "./runs.ts";
import { type Json, ok, type Team, team } from "./team.ts";

/** Ticket site#1 accepted and landed by the Queue. */
async function land(t: Team): Promise<void> {
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, a, "take"))).entry as Json;
  await ok(step(t, a, q, "intent", intent("a", "b", 0)));
  expect((await ok(step(t, a, q, "seen", observed("b", true)))).state).toBe("done");
}

const second = (t: Team) => ticket(t, { title: "Footer", criteria: ["it shows"], profile: "web" });
const request = (t: Team) => get(t, t.alex, "/requests/site");

test("a last Ticket superseded after a landed one closes the Request", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  await second(t);
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, a, "take"))).entry as Json;
  await ok(step(t, a, q, "intent", intent("a", "b", 0)));
  await ok(step(t, a, q, "seen", observed("b", true)));
  expect((await request(t)).state).toBe("building");
  expect((await ok(go(t, t.alex, 2, "superseded"))).state).toBe("superseded");
  const req = await request(t);
  expect(req.state).toBe("done");
  const words = await thread(t, t.alex, req.thread_id);
  expect(words.some((l) => l.includes("The Request is done"))).toBe(true);
});

test("a landing after a superseded Ticket closes the Request", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  await second(t);
  await ok(go(t, t.alex, 2, "superseded"));
  expect((await request(t)).state).toBe("building");
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, a, "take"))).entry as Json;
  await ok(step(t, a, q, "intent", intent("a", "b", 0)));
  await ok(step(t, a, q, "seen", observed("b", true)));
  expect((await request(t)).state).toBe("done");
});

test("every Ticket superseded leaves the Request open for the lead, not a person", async () => {
  const t = await team();
  await ready(t);
  await second(t);
  await ok(go(t, t.alex, 2, "superseded"));
  expect((await request(t)).state).toBe("building");
  await ok(go(t, t.alex, 1, "superseded"));
  const req = await request(t);
  expect(req.state).toBe("building");
  const words = await thread(t, t.alex, req.thread_id);
  expect(words.some((l) => l.includes("The lead decides"))).toBe(true);
  const items = ((await get(t, t.alex, "/waiting")).items ?? []) as Json[];
  expect(items.filter((i) => i.name === "site" && i.kind === "request")).toEqual([]);
});

test("an open Ticket keeps the Request in Building", async () => {
  const t = await team();
  await ready(t);
  await second(t);
  await ok(go(t, t.alex, 2, "superseded"));
  const req = await request(t);
  expect(req.state).toBe("building");
  const words = await thread(t, t.alex, req.thread_id);
  expect(words.some((l) => l.includes("The Request is done"))).toBe(false);
});

test("every Ticket Done still closes the Request", async () => {
  const t = await team();
  await land(t);
  const req = await request(t);
  expect(req.state).toBe("done");
  const words = await thread(t, t.alex, req.thread_id);
  expect(words.some((l) => l.includes("The Request is done"))).toBe(true);
});
