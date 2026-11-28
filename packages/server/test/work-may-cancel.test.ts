/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The `may_cancel` flag of the Request view: true only where a move to
// cancelled by the same caller is not refused.

import { expect, test } from "bun:test";
import { agent, session } from "./agent.ts";
import { building, get, reqMove, seat, send, site } from "./board.ts";
import { accepted, intent, queueDevice, step, take } from "./queue.ts";
import { allowed, ready, runner } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

const flag = async (t: Awaited<ReturnType<typeof team>>, who: string) =>
  (await get(t, who, "/requests/site")).may_cancel;

test("a person may cancel a Request in inbox, shaping or building, and the move agrees", async () => {
  const t = await team();
  await site(t);
  expect(await flag(t, t.alex)).toBe(true);
  await ok(reqMove(t, t.alex, "site", "shaping"));
  expect(await flag(t, t.alex)).toBe(true);
  const rev = (await get(t, t.alex, "/requests/site")).rev;
  await ok(send(t, "PUT", t.alex, "/requests/site/spec", { spec: "Goal: one page.", if_rev: rev }));
  await ok(reqMove(t, t.alex, "site", "building"));
  expect(await flag(t, t.alex)).toBe(true);
  const r = await ok(reqMove(t, t.alex, "site", "cancelled"));
  expect(r.state).toBe("cancelled");
  expect(r.may_cancel).toBe(false);
});

test("the flag is false for an agent, and for a finished Request", async () => {
  const t = await team();
  await site(t);
  const builder = String((await session(t.srv, await agent(t, t.alex, "builder", 1))).token);
  await seat(t, "builder");
  expect(await flag(t, builder)).toBe(false);
  expect(await flag(t, t.alex)).toBe(true);
  await building(t);
  expect(await flag(t, builder)).toBe(false);
  await ok(reqMove(t, t.alex, "site", "done"));
  expect(await flag(t, t.alex)).toBe(false);
});

test("the flag is false while a cancel is pending", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, a, "take"))).entry as Json;
  await ok(step(t, a, q, "intent", intent("a", "b", 0)));
  expect(await flag(t, t.alex)).toBe(true);
  const r = await ok(reqMove(t, t.alex, "site", "cancelled"));
  expect(r.cancel_pending).toBe(true);
  expect(r.may_cancel).toBe(false);
  expect(await flag(t, t.alex)).toBe(false);
});
