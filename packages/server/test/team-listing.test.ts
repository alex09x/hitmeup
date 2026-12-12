/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Team listing (hitmeup-server tests/web_team.rs).

import { expect, test } from "bun:test";
import { code, enroll, key } from "./agent.ts";
import { get, post, send, ticket } from "./board.ts";
import { allowed, claim, end, ready, runner, tokenOf, webProfile } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

const seatOf = (v: Json, agent: string, role: string) =>
  (v.seats as Json[]).find((s) => s.agent === agent && s.role === role) as Json;

test("a visible active assignment survives a newer finished run", async () => {
  const t = await team();
  const profile = await ready(t);
  const [builder, device] = await runner(t, "builder", 31);
  const before = await get(t, t.alex, "/team");
  const k = seatOf(before, "builder", "builder").key;
  const restricted = await get(t, t.dave, "/team");
  expect(seatOf(restricted, "builder", "builder").key).not.toBe(k);
  expect(JSON.stringify(before)).not.toContain(device);
  const first = await ok(claim(t, builder, "first", allowed(profile)));
  // Made in a building Request with no blocker: Ready at once.
  await ticket(t, { title: "Second", criteria: ["works"], profile: "web" });
  const second = await ok(claim(t, builder, "second", allowed(profile)));
  expect((first.run as Json).id).not.toBe((second.run as Json).id);
  await ok(end(t, builder, second.run as Json, "end-second", 0));
  const seat = seatOf(await get(t, t.alex, "/team"), "builder", "builder");
  expect(seat.key).toBe(k);
  expect(seat.state).toBe("Working");
  expect((seat.current as Json).name).toBe("site#1");
  expect((seat.last as Json).id).toBe((second.run as Json).id);
});

test("same-machine seats are distinct and revoked queue devices disappear", async () => {
  const t = await team();
  await webProfile(t);
  const [firstToken, first] = await runner(t, "builder", 32);
  const second = await enroll(t.srv, t.name, "builder", await code(t, t.alex, "builder"), key(33));
  await ok(send(t, "PUT", t.alex, `/runners/builder/${second.device_id}`, {}));
  const queueDevices: string[] = [];
  for (const seed of [34, 35]) {
    const d = await enroll(t.srv, t.name, "builder", await code(t, t.alex, "builder"), key(seed));
    queueDevices.push(d.device_id);
  }
  for (const d of queueDevices)
    await ok(send(t, "PUT", t.alex, `/queue/devices/builder/${d}`, { repo: "web" }));
  const secondToken = await tokenOf(t, second);
  for (const tok of [firstToken, secondToken]) {
    await ok(
      send(t, "PUT", tok, "/agents/builder/runtime", {
        mode: "hosted",
        state: "idle",
        machine: "same",
      }),
    );
  }
  const snapshot = await get(t, t.dave, "/team");
  const seats = snapshot.seats as Json[];
  const keys = new Set(seats.map((s) => String(s.key)));
  expect(keys.size).toBe(seats.length);
  const text = JSON.stringify(snapshot);
  for (const d of [first, second.device_id, ...queueDevices]) expect(text).not.toContain(d);
  expect(seats.filter((s) => s.role === "queue").length).toBe(2);
  expect(seats.filter((s) => s.role === "chat").length).toBe(2);
  await ok(
    send(t, "PUT", secondToken, "/agents/builder/runtime", {
      mode: "hosted",
      state: "running",
      machine: "renamed",
      seq: 1,
    }),
  );
  const updated = await get(t, t.dave, "/team");
  expect(new Set((updated.seats as Json[]).map((s) => String(s.key)))).toEqual(keys);
  await ok(send(t, "DELETE", t.alex, `/agents/builder/devices/${queueDevices[0]}`, {}));
  const after = await get(t, t.dave, "/team");
  expect((after.seats as Json[]).filter((s) => s.role === "queue").length).toBe(1);
});

test("labels belong to the attempt and its actual journal lines", async () => {
  const t = await team();
  const profile = await ready(t);
  const [builder] = await runner(t, "builder", 3);
  const provider = { tool: "pi", model: "trial-a" };
  for (const label of ["͏", "́", "️"]) {
    const blank = { key: "blank-label", allowed: [], provider: { tool: label, model: "v" } };
    expect((await post(t, builder, "/runs/claim", blank)).status).toBe(400);
  }
  const body = { key: "reported", machine: "studio", allowed: allowed(profile), provider };
  const bad = { key: "invalid", allowed: [], provider: { tool: "one\ntwo", model: "v" } };
  expect((await post(t, builder, "/runs/claim", bad)).status).toBe(400);
  await ok(
    post(t, builder, "/runs/claim", {
      key: "empty-poll",
      machine: "studio",
      allowed: [],
      provider,
    }),
  );
  const before = await get(t, t.dave, "/team");
  const h = await ok(post(t, builder, "/runs/claim", body));
  const seat = seatOf(await get(t, t.alex, "/team"), "builder", "builder");
  expect(seat.state).toBe("Working");
  expect(seat.provider).toEqual(provider);
  expect((seat.current as Json).name).toBe("site#1");
  const restricted = await get(t, t.dave, "/team");
  expect(restricted.seats).toEqual(before.seats);
  const text = JSON.stringify(restricted);
  expect(text).not.toContain("site#1");
  expect(text).not.toContain(String((h.run as Json).id));
  const again = await ok(post(t, builder, "/runs/claim", body));
  expect((again.run as Json).id).toBe((h.run as Json).id);
  const wrong = { ...body, provider: { ...provider, model: "new-model" } };
  expect((await post(t, builder, "/runs/claim", wrong)).ok).toBe(false);
  await ok(end(t, builder, h.run as Json, "done", 0));
  const tk = await get(t, t.alex, "/requests/site/tickets/1");
  expect(((tk.runs as Json[])[0] as Json).provider).toEqual(provider);
  const late = {
    key: "idle",
    machine: "studio",
    allowed: [],
    provider: { tool: "pi", model: "trial-b" },
  };
  await ok(post(t, builder, "/runs/claim", late));
  const idle = seatOf(await get(t, t.alex, "/team"), "builder", "builder");
  expect((idle.provider as Json).model).toBe("trial-b");
  expect(((idle.last as Json).provider as Json).model).toBe("trial-a");
  const runs = (await get(t, t.alex, "/requests/site/tickets/1")).runs as Json[];
  expect((runs[0] as Json).provider).toEqual(provider);
  for (const op of ["claimed", "run_ended"]) {
    const entry = (tk.log as Json[]).find((e) => e.op === op) as Json;
    expect(entry.run_id).toBe((h.run as Json).id);
  }
});
