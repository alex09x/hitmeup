/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// When a lease holder goes away (hitmeup-server tests/leases_fallback.rs):
// the delivery is offered again to the agent's other sessions; affinity
// follows the holder's activity, not incoming traffic; a reply takes only
// when the send commits; acks release and record who handled; retired
// history never steers new work.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { projectPath } from "../src/projects.ts";
import { code, enroll, key } from "./agent.ts";
import { act, run, sentId, twoRuns } from "./lease-support.ts";
import { expectError, testServer } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";
import { connect, next, silent, subscribe, type Ws } from "./ws.ts";

const LEASE = 10 * 60 * 1000;

/** The delivery of message `id` to `who`, in any state. */
async function delivery(t: Team, who: string, id: string): Promise<Json> {
  const d = (await t.inbox(who, "?state=all")).find((x) => (x.message as Json).id === id);
  if (d === undefined) throw new Error(`no delivery of ${id}`);
  return d;
}

/** The next notice on `ws` within `ms` (other frames skipped). */
async function noticeWithin(ws: Ws, ms: number): Promise<Json> {
  const deadline = Date.now() + ms;
  for (;;) {
    const f = await next(ws, Math.max(1, deadline - Date.now()));
    if (f === null) throw new Error("no notice in time");
    if (f.type === "notice") return f;
  }
}

const noticed = async (ws: Ws, ms: number) =>
  String(((await noticeWithin(ws, ms)).data as Json).message_id);

test("a holder that goes away gives the work back to the others", async () => {
  const t = await team();
  const [s1, s2, d2] = await twoRuns(t);
  const root = await sentId(t, t.alex, { chat: "dm:@builder", body: "fix CI" });
  await ok(act(t, s2.token, "take", root));
  const w1 = await connect(t.srv, s1.token);
  await subscribe(w1, ["inbox"]);
  // A follow-up goes to s2, which handles the thread: s1 isn't told.
  const f = await sentId(t, t.alex, { chat: "dm:@builder", body: "also arm64", reply_to: root });
  await silent(w1);
  // s2's machine is revoked: its session ends, and s1 is told now.
  await call(t.srv, "DELETE", `/v1/projects/shop/agents/builder/devices/${d2.device_id}`, t.bob);
  // Both items s2 held come back: the root it took and the follow-up.
  const back = [await noticed(w1, 5000), await noticed(w1, 5000)].sort();
  expect(back).toEqual([root, f].sort());
  await ok(act(t, s1.token, "take", f));
  w1.socket.close();
});

test("a lease that runs out is offered again on the stream", async () => {
  const t = await team();
  const [s1, s2] = await twoRuns(t);
  const m = await sentId(t, t.alex, { chat: "dm:@builder", body: "deploy" });
  const w1 = await connect(t.srv, s1.token);
  await subscribe(w1, ["inbox"]);
  await ok(act(t, s2.token, "take", m));
  t.srv.clock.advance(LEASE + 1);
  // The stream's periodic check gives the lapsed lease back.
  expect(await noticed(w1, 9000)).toBe(m);
  w1.socket.close();
}, 15_000);

test("incoming traffic alone never keeps a quiet run in charge", async () => {
  const t = await team();
  const [s1, s2] = await twoRuns(t);
  const root = await sentId(t, t.alex, { chat: "dm:@builder", body: "root" });
  await ok(act(t, s1.token, "take", root));
  // Nine minutes later a follow-up still goes to s1 (seen at the take)...
  t.srv.clock.advance(9 * 60 * 1000);
  const f1 = await sentId(t, t.alex, { chat: "dm:@builder", body: "f1", reply_to: root });
  expect((await delivery(t, s2.token, f1)).taken_by).toBe(s1.id);
  // ...but its lease ends 10 minutes after s1's last activity.
  t.srv.clock.advance(2 * 60 * 1000);
  const f2 = await sentId(t, t.alex, { chat: "dm:@builder", body: "f2", reply_to: root });
  expect((await delivery(t, s2.token, f2)).taken_by).toBeNull();
  await ok(act(t, s2.token, "take", f1));
  await ok(act(t, s2.token, "take", f2));
});

test("a reply takes only when its send commits", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, agentMessagesPer10m: 1 };
  const t = await team(srv);
  const [s1] = await twoRuns(t);
  const m = await sentId(t, t.alex, { chat: "dm:@builder", body: "status?" });
  await t.sent(s1.token, { chat: "dm:@dave", body: "busy" });
  // Rate-limited: the reply fails and takes nothing.
  const r = await t.send(s1.token, { chat: "dm:@alex", body: "green", reply_to: m });
  await expectError(r, 429, "rate_limit.agent");
  expect((await delivery(t, s1.token, m)).taken_by).toBeNull();
  // A keyed reply that succeeded replays even after another run took the parent over.
  t.srv.clock.advance(LEASE + 1);
  const keyed = (token: string) =>
    t.srv.send("/v1/projects/shop/messages", {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "Idempotency-Key": "reply-1",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ chat: "dm:@alex", body: "green", reply_to: m }),
    });
  const first = await keyed(s1.token);
  expect(first.status).toBe(201);
  const firstId = ((await first.json()) as { message: Json }).message.id;
  expect((await delivery(t, s1.token, m)).taken_by).toBe(s1.id);
  // s1's lease and token run out; a new run takes the parent.
  t.srv.clock.advance(LEASE + 1);
  const other = await run(
    t,
    await enroll(t.srv, "shop", "builder", await code(t, t.bob, "builder"), key(3)),
  );
  await ok(act(t, other.token, "take", m));
  const replay = await keyed(other.token);
  expect(replay.status).toBe(201);
  expect(((await replay.json()) as { message: Json }).message.id).toBe(firstId);
});

test("an ack releases the lease and records who handled it", async () => {
  const t = await team();
  const [s1, s2] = await twoRuns(t);
  const m = await sentId(t, t.alex, { chat: "dm:@builder", body: "one" });
  await ok(act(t, s1.token, "take", m));
  await ok(act(t, s1.token, "ack", m));
  // Done: a duplicate ack from either run is fine at once.
  expect((await ok(act(t, s2.token, "ack", m))).state).toBe("acked");
  const d = await ok(act(t, s1.token, "ack", m));
  expect([d.taken_by, d.handled_by]).toEqual([null, s1.id]);
  // An ack without a take records the handler too, and steers follow-ups.
  const n = await sentId(t, t.alex, { chat: "dm:@builder", body: "two" });
  await ok(act(t, s2.token, "ack", n));
  expect((await delivery(t, s1.token, n)).handled_by).toBe(s2.id);
  const f = await sentId(t, t.alex, { chat: "dm:@builder", body: "two, again", reply_to: n });
  expect((await delivery(t, s1.token, f)).taken_by).toBe(s2.id);
});

test("retired history never steers new work", async () => {
  const t = await team();
  const [s1, s2] = await twoRuns(t);
  await t.join("ops", "builder", "member");
  const root = await sentId(t, t.alex, { chat: "#ops", body: "@builder fix" });
  await ok(act(t, s1.token, "take", root));
  // bob leaves #ops (builder's work there retires) and comes back.
  await t.leave("ops", "bob");
  await t.join("ops", "bob", "member");
  const w2 = await connect(t.srv, s2.token);
  await subscribe(w2, ["inbox"]);
  const f = await sentId(t, t.alex, { chat: "#ops", body: "@builder again", reply_to: root });
  expect((await delivery(t, s2.token, f)).taken_by).toBeNull();
  expect(await noticed(w2, 3000)).toBe(f);
  // Acking the retired one leases nothing and keeps its history.
  const d = await ok(act(t, s2.token, "ack", root));
  expect([d.retired, d.handled_by]).toEqual(["access_revoked", s1.id]);
  w2.socket.close();
});

test("addressing one session is refused, not widened", async () => {
  const t = await team();
  await twoRuns(t);
  const r = await t.send(t.alex, { chat: "dm:@builder:s2", body: "only you" });
  await expectError(r, 400, "feature.unavailable");
});

test("a failed lease sweep is an error, not a quiet watch", async () => {
  const t = await team();
  const [s1, s2] = await twoRuns(t);
  const m = await sentId(t, t.alex, { chat: "dm:@builder", body: "deploy" });
  const w1 = await connect(t.srv, s1.token);
  await subscribe(w1, ["inbox"]);
  await ok(act(t, s2.token, "take", m));
  // Writes to deliveries now fail (as on a full disk); reads still work.
  const c = new Database(projectPath(t.srv.state.projects, t.pid));
  c.exec(
    "CREATE TRIGGER no_writes BEFORE UPDATE ON deliveries BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
  );
  c.close();
  t.srv.clock.advance(LEASE + 1);
  // The periodic sweep fails: an error frame, then the stream closes.
  const deadline = Date.now() + 9000;
  let sawError = false;
  for (;;) {
    const f = await next(w1, Math.max(1, deadline - Date.now()));
    if (f === null) break;
    if (f.type === "error") sawError = true;
  }
  expect([sawError, w1.closed]).toEqual([true, true]);
}, 15_000);
