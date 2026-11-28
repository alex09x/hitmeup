/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A trace names the session working on a request (hitmeup-server
// tests/trace_sessions.rs): the live lease (session, until) while it is
// taken, and the session that handled it, kept after it is done.

import { expect, test } from "bun:test";
import { agent } from "./agent.ts";
import { act, run, sentId } from "./lease-support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const row = async (t: Team, id: string) =>
  ((await ok(t.get(t.alex, `/v1/projects/shop/messages/${id}/trace`))).items as Json[])[0] as Json;

test("a trace names the session that took and handled a request", async () => {
  const t = await team();
  const s = await run(t, await agent(t, t.bob, "builder", 1));
  const id = await sentId(t, t.alex, { chat: "dm:@builder", body: "rebuild arm64" });
  // Not taken yet: no lease, handled by nobody.
  let r = await row(t, id);
  expect([r.lease, r.handled_by]).toEqual([null, null]);
  // Taken: the lease names the session and its end.
  await ok(act(t, s.token, "take", id));
  r = await row(t, id);
  const lease = r.lease as Json;
  expect([lease.session, String(lease.until).endsWith("Z"), r.handled_by]).toEqual([
    s.id,
    true,
    s.id,
  ]);
  // Done: the lease is gone, who handled it stays.
  await ok(act(t, s.token, "ack", id));
  r = await row(t, id);
  expect([r.lease, r.handled_by, r.state]).toEqual([null, s.id, "acked"]);
});

test("a lapsed lease is not shown before any sweep", async () => {
  const t = await team();
  const s = await run(t, await agent(t, t.bob, "builder", 1));
  const id = await sentId(t, t.alex, { chat: "dm:@builder", body: "rebuild" });
  await ok(act(t, s.token, "take", id));
  // Past the lease's end, nothing has released it yet: not held; who took it stays.
  t.srv.clock.advance(10 * 60 * 1000 + 1);
  const r = await row(t, id);
  expect([r.lease, r.handled_by]).toEqual([null, s.id]);
});
