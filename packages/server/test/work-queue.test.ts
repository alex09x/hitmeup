/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The landing Queue over the API (hitmeup-server tests/work_queue.rs).

import { expect, test } from "bun:test";
import { get, go, reqMove, send, thread, ticket } from "./board.ts";
import { accepted, intent, observed, queueDevice, step, take } from "./queue.ts";
import { allowed, claim, ready, runner } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

const entry = async (r: Promise<Response>) => (await ok(r)).entry as Json;

test("a queue claim serializes workers and acceptance order then replays the readback", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b, bDevice] = await runner(t, "builder", 1);
  const first = await accepted(t, 1, b, list);
  expect(first.queue).toBe("no_device");
  await ticket(t, { title: "Second change", criteria: ["it opens"], profile: "web" });
  // A Ticket made in a building Request is Ready already.
  if ((await get(t, t.alex, "/requests/site/tickets/2")).state !== "ready")
    await ok(go(t, t.alex, 2, "ready"));
  await accepted(t, 2, b, list);
  await expectError(await take(t, b, "unauthorized"), 403, "scope.forbidden");
  await expectError(
    await send(t, "PUT", t.alex, `/queue/devices/builder/${bDevice}`, { repo: "web" }),
    422,
    "work.move_refused",
  );
  const a = await queueDevice(t, "lander", 2);
  const z = await queueDevice(t, "standby", 3);
  const [u, v] = await Promise.all([entry(take(t, a, "one")), entry(take(t, z, "two"))]);
  let winner: string;
  let q: Json;
  if (u === null) [winner, q] = [z, v];
  else {
    expect(v).toBeNull();
    [winner, q] = [a, u];
  }
  expect(q.name).toBe("site#1");
  await expectError(
    await step(t, winner, q, "unchecked", observed("b", true)),
    410,
    "work.run_gone",
  );
  await expectError(await step(t, winner, q, "red", intent("a", "b", 1)), 400, "request.invalid");
  expect((await ok(step(t, winner, q, "intent", intent("a", "b", 0)))).phase).toBe("landing");
  await expectError(await go(t, t.alex, 1, "accepted"), 422, "work.move_refused");
  const landed = await ok(step(t, winner, q, "observed", observed("b", true)));
  expect(landed.state).toBe("done");
  const board = await get(t, t.alex, "/board");
  const req0 = (board.requests as Json[])[0] as Json;
  expect(((req0.tickets as Json[])[0] as Json).landing).toEqual({
    branch: "main",
    head: "b".repeat(40),
  });
  expect(await ok(step(t, winner, q, "observed", observed("b", true)))).toEqual(landed);
  const second = await entry(take(t, a, "next"));
  expect(second.name).toBe("site#2");
  expect((await ok(step(t, a, second, "intent2", intent("b", "c", 0)))).phase).toBe("landing");
  expect((await ok(step(t, a, second, "observed2", observed("c", true)))).state).toBe("done");
  const req = await get(t, t.alex, "/requests/site");
  expect(req.state).toBe("done");
  const words = await thread(t, t.alex, req.thread_id);
  expect(words.some((l) => l.includes("The Request is done"))).toBe(true);
});

test("withdrawal before the intent holds that acceptance out of the queue", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const q = await queueDevice(t, "lander", 2);
  const run = await entry(take(t, q, "take"));
  expect((await ok(go(t, t.alex, 1, "accepted"))).queue).toBe("withdrawn");
  await expectError(await step(t, q, run, "stale", intent("a", "b", 0)), 410, "work.run_gone");
  expect(await entry(take(t, q, "empty"))).toBeNull();
});

for (const hadIntent of [false, true]) {
  test(`request cancellation waits only after a landing intent (intent: ${hadIntent})`, async () => {
    const t = await team();
    const list = allowed(await ready(t));
    const [b] = await runner(t, "builder", 1);
    await accepted(t, 1, b, list);
    const a = await queueDevice(t, "lander", 2);
    const q = await entry(take(t, a, "take"));
    if (hadIntent) await ok(step(t, a, q, "intent", intent("a", "b", 0)));
    const r = await ok(reqMove(t, t.alex, "site", "cancelled"));
    expect(r.cancel_pending).toBe(hadIntent);
    if (!hadIntent) {
      expect(r.state).toBe("cancelled");
      await expectError(await step(t, a, q, "too-late", intent("a", "b", 0)), 410, "work.run_gone");
      return;
    }
    await ok(step(t, a, q, "unknown", { action: "unknown" }));
    t.srv.clock.advance(11 * 60_000);
    const other = await queueDevice(t, "recovery", 3);
    const recovered = await entry(take(t, other, "recover"));
    expect(recovered.head).toBe("b".repeat(40));
    expect(recovered.phase).toBe("unknown");
    expect(recovered.title === undefined && recovered.profile === undefined).toBe(true);
    expect((await ok(step(t, other, recovered, "seen", observed("b", true)))).state).toBe("done");
    const after = await get(t, t.alex, "/requests/site");
    expect([after.state, after.cancel_pending]).toEqual(["cancelled", false]);
  });
}

test("a last Ticket cancelled while it lands leaves its Request in Building", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = await entry(take(t, a, "take"));
  await ok(step(t, a, q, "intent", intent("a", "b", 0)));
  await ok(go(t, t.alex, 1, "cancelled"));
  expect((await ok(step(t, a, q, "moved", observed("c", false)))).state).toBe("cancelled");
  const req = await get(t, t.alex, "/requests/site");
  expect(req.state).toBe("building");
  const words = await thread(t, t.alex, req.thread_id);
  expect(words.some((l) => l.includes("The last open Ticket was cancelled"))).toBe(true);
  expect(words.some((l) => l.includes("The Request is done"))).toBe(false);
});

test("a stale base rebuilds and a changed diff requires review", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const q = await queueDevice(t, "lander", 2);
  const first = await entry(take(t, q, "take"));
  await ok(step(t, q, first, "intent", intent("a", "b", 0)));
  expect((await ok(step(t, q, first, "changed", observed("c", false)))).phase).toBe("waiting");
  const next = await entry(take(t, q, "again"));
  expect(next.id).toBe(first.id);
  expect(next.fence).not.toBe(first.fence);
  const v = await ok(step(t, q, next, "recheck", { ...intent("c", "d", 0), action: "recheck" }));
  expect(v.state).toBe("review");
  const tk = await get(t, t.alex, "/requests/site/tickets/1");
  expect(((tk.runs as Json[])[0] as Json).head_sha).toBe("d".repeat(40));
  expect(tk.accepted_candidate).toBeNull();
});

test("a conflict returns the candidate for one fix round", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  const built = await accepted(t, 1, b, list);
  const q = await queueDevice(t, "lander", 2);
  const run = await entry(take(t, q, "take"));
  const red = { action: "red", why: "The candidate conflicts with the base." };
  expect((await ok(step(t, q, run, "conflict", red))).state).toBe("ready");
  const next = await ok(claim(t, b, "fix", list));
  expect((next.run as Json).purpose).toBe("fix");
  expect((next.ticket as Json).fix_round).toBe(1);
  expect((next.previous as Json).run).toBe(built.accepted_candidate);
});

test("the queue lands on the runner's own checks only as the server proves them", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  const built = await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = await entry(take(t, a, "one"));
  // The hand-off offers the candidate's own passed checks: same owner.
  const source = q.source as Json;
  const own = source.checked as Json;
  const run = ((built.runs as Json[])[0] as Json).id;
  expect(own.run).toBe(run);
  expect([own.head, own.base]).toEqual([source.head, source.base]);
  const land = (old: unknown, by: unknown) => ({
    action: "intent",
    old,
    head: source.head,
    checks: [],
    checked_by: by,
  });
  // The base moved since the Run: its checks do not stand.
  await expectError(
    await step(t, a, q, "moved", land("c".repeat(40), run)),
    400,
    "request.invalid",
  );
  // Another Run's name proves nothing.
  await expectError(
    await step(t, a, q, "other", land(source.base, "01JOTHER")),
    400,
    "request.invalid",
  );
  // The very commit on the very base: it lands on the Run's own checks.
  expect((await ok(step(t, a, q, "proved", land(source.base, run)))).phase).toBe("landing");
});
