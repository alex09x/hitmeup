/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Queue claim that asks for a batch (the merge train, no Rust counterpart):
// it takes the lead and the next waiting pr_green entries of the base in one
// go; nothing else on that base is claimed while the batch is held; the same
// key gives the open members again, the lowest position first; a recovery
// takes the open members together; a claim without the flag takes one entry.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { queueSetLanding } from "@hitmeup/store/src/project/queue-landing.ts";
import { get, post, reqMove, send } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { broadcaster } from "./lease-support.ts";
import { intent, queueDevice, step, take } from "./queue.ts";
import {
  all,
  batchMax,
  entryOf,
  land,
  row,
  rows,
  type Stand,
  stand,
  takeBatch,
} from "./queue-batch.ts";
import { allowed, claim, end } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok } from "./team.ts";

const names = (r: Json) => all(r).map((q) => q.name);
const LEASE_OVER = 11 * 60_000;

test("c1: a batch claim takes the lead and the next waiting pr_green entries, capped by the setting, in id order", async () => {
  const s = await stand(5);
  const r = await takeBatch(s.t, s.lander, "one");
  expect(names(r)).toEqual(["site#1", "site#2", "site#3", "site#4"]);
  const lead = r.entry as Json;
  const members = all(r);
  expect(members.map((q) => [q.phase, q.batch_id, q.batch_pos])).toEqual([
    ["checking", lead.id, 0],
    ["checking", lead.id, 1],
    ["checking", lead.id, 2],
    ["checking", lead.id, 3],
  ]);
  expect(members.map((q) => q.landing)).toEqual(["pr_green", "pr_green", "pr_green", "pr_green"]);
  // In id order, on one device with one lease; each hand-off carries its own row's fence.
  const ids = members.map((q) => Number(q.id));
  expect(ids).toEqual([...ids].sort((a, b) => a - b));
  const held = members.map((q) => row(s.db, q.id) as Json);
  expect(new Set(held.map((h) => h.device_id)).size).toBe(1);
  expect(new Set(held.map((h) => h.lease_until)).size).toBe(1);
  expect(members.map((q) => q.fence)).toEqual(held.map((h) => h.fence));
  // The fifth entry waits, outside any batch.
  expect(row(s.db, await entryOf(s, 5))).toMatchObject({
    phase: "waiting",
    batch_id: null,
    batch_pos: null,
  });
});

for (const [max, want] of [
  [2, ["site#1", "site#2"]],
  [1, ["site#1"]],
] as const) {
  test(`c1: queue_batch_max ${max} takes ${want.length} entries`, async () => {
    const s = await stand(3);
    await batchMax(s.t, max);
    const r = await takeBatch(s.t, s.lander, "one");
    expect(names(r)).toEqual([...want]);
    // A batch of one is a single entry: no batch columns.
    if (max === 1) expect((r.entry as Json).batch_id).toBeNull();
    else expect((r.batch as Json[])[0]).toMatchObject({ batch_id: (r.entry as Json).id });
  });
}

test("c2: a claim without the flag takes one entry and an empty batch", async () => {
  const s = await stand(3);
  const r = await ok(take(s.t, s.lander, "one"));
  expect(r.batch).toEqual([]);
  expect(r.entry).toMatchObject({ name: "site#1", batch_id: null, batch_pos: null });
  expect(row(s.db, await entryOf(s, 2))).toMatchObject({ phase: "waiting", batch_id: null });
});

test("c2: a group branch, another landing mode and an entry the caller may not act on give no member", async () => {
  // site#4 is built with profile web2, which lander's policy does not allow; lander2 (no
  // policy reported yet) keeps it admitted.
  const s = await stand(5, { 4: "web2" });
  await queueDevice(s.t, "lander2", 3);
  const [grouped, other, denied] = [await entryOf(s, 2), await entryOf(s, 3), await entryOf(s, 4)];
  write(s.db, (c) =>
    c.query("UPDATE work_queue SET group_branch='hmu/group/g1' WHERE id=?1").run(grouped),
  );
  queueSetLanding(s.db, other, "pr_person");
  const r = await takeBatch(s.t, s.lander, "one");
  expect(names(r)).toEqual(["site#1", "site#5"]);
  expect((r.batch as Json[])[0]).toMatchObject({ batch_pos: 1, batch_id: (r.entry as Json).id });
  // The skipped entries wait, untouched.
  for (const id of [grouped, other, denied])
    expect(row(s.db, id)).toMatchObject({ phase: "waiting", fence: 0, batch_id: null });
});

test("c2: a red base gives no member: the fix main Ticket is claimed alone", async () => {
  const s = await stand(2);
  const { t } = s;
  await ok(send(t, "PUT", t.alex, "/repos/web/link", { github: "https://github.com/Acme/Shop" }));
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  const report = (state: string, c: string) =>
    ok(
      call(t.srv, "POST", "/v1/worker/projects/shop/repos/web/ci/base", machine, {
        branch: "main",
        state,
        head_sha: c.repeat(40),
        ...(state === "red"
          ? { run_url: "https://github.com/acme/shop/actions/runs/7", excerpt: "FAIL a.test.ts" }
          : {}),
      }),
    );
  await report("green", "a");
  await report("red", "b");
  const code = await fixTicket(s);
  const r = await takeBatch(t, s.lander, "one");
  expect(names(r)).toEqual([`${code}#1`]);
  expect((r.entry as Json).batch_id).toBeNull();
  for (const n of [1, 2])
    expect(row(s.db, await entryOf(s, n))).toMatchObject({ phase: "waiting", batch_id: null });
});

/** The "fix main" Request of the red base, in Building, with one Ticket built and accepted. */
async function fixTicket(s: Stand): Promise<string> {
  const { t } = s;
  const items = (await get(t, t.alex, "/requests")).items as Json[];
  const code = String(items.find((r) => r.title === "fix main")?.code);
  await ok(reqMove(t, t.alex, code, "shaping"));
  const rev = (await get(t, t.alex, `/requests/${code}`)).rev;
  const spec = { spec: "Goal: main is green.\nNon-goals: more.", if_rev: rev };
  await ok(send(t, "PUT", t.alex, `/requests/${code}/spec`, spec));
  await ok(reqMove(t, t.alex, code, "building"));
  const body = { title: "Fix the base", criteria: ["main is green"], profile: "web" };
  await ok(post(t, t.alex, `/requests/${code}/tickets`, body));
  const path = `/requests/${code}/tickets/1`;
  const move = async (to: string) =>
    ok(post(t, t.alex, `${path}/move`, { to, if_rev: (await get(t, t.alex, path)).rev }));
  if ((await get(t, t.alex, path)).state !== "ready") await move("ready");
  await broadcaster(t, "builder");
  await broadcaster(t, "lander");
  const h = await ok(claim(t, s.builder, "build-fix", s.list));
  await ok(end(t, s.builder, h.run as Json, "end-fix", 0));
  await move("accepted");
  return code;
}

test("c3: while a batch is held another device takes nothing on that base, also after its lead is Done", async () => {
  const s = await stand(4);
  const other = await queueDevice(s.t, "lander2", 3);
  const r = await takeBatch(s.t, s.lander, "one");
  expect(all(r)).toHaveLength(4);
  expect(await takeBatch(s.t, other, "two")).toEqual({ entry: null, batch: [] });
  expect((await ok(take(s.t, other, "three"))).entry).toBeNull();
  expect((await land(s.t, s.lander, r.entry as Json, 0)).state).toBe("done");
  expect(await takeBatch(s.t, other, "four")).toEqual({ entry: null, batch: [] });
  // The claiming device itself takes nothing more under a new key either.
  expect((await takeBatch(s.t, s.lander, "five")).entry).toBeNull();
});

test("c3: the same key returns the same set and changes no row; after the lead is Done and with intents", async () => {
  const s = await stand(4);
  const r = await takeBatch(s.t, s.lander, "one");
  const before = rows(s.db);
  const again = await takeBatch(s.t, s.lander, "one");
  expect(again).toEqual(r);
  expect(await takeBatch(s.t, s.lander, "one", "?replay_only=true")).toEqual(r);
  expect(rows(s.db)).toEqual(before);
  const [lead, m1, m2, m3] = all(r) as [Json, Json, Json, Json];
  await land(s.t, s.lander, lead, 0);
  await ok(step(s.t, s.lander, m1, "renew-1", { action: "renew" }));
  await ok(step(s.t, s.lander, m1, "intent-1", intent("b", "c", 0)));
  await ok(step(s.t, s.lander, m2, "intent-2", intent("c", "d", 0)));
  const settled = rows(s.db);
  const later = await takeBatch(s.t, s.lander, "one");
  expect(all(later).map((q) => [q.id, q.phase, q.batch_pos, q.fence])).toEqual([
    [m1.id, "landing", 1, m1.fence],
    [m2.id, "landing", 2, m2.fence],
    [m3.id, "checking", 3, m3.fence],
  ]);
  expect((later.entry as Json).batch_id).toBe(lead.id);
  expect(rows(s.db)).toEqual(settled);
});

test("c3: after one, two and three of four members are Done the same key returns the open rest in order", async () => {
  const s = await stand(4);
  const r = await takeBatch(s.t, s.lander, "one");
  const members = all(r);
  const leadId = (r.entry as Json).id;
  for (let done = 1; done <= 3; done++) {
    const q = members[done - 1] as Json;
    // Each member steps with its own fence; the one merged is Done, the others stay.
    expect((await land(s.t, s.lander, q, done - 1)).state).toBe("done");
    expect(row(s.db, q.id)).toMatchObject({ phase: "done", batch_id: leadId, batch_pos: done - 1 });
    const before = rows(s.db);
    const again = await takeBatch(s.t, s.lander, "one");
    expect(all(again).map((m) => m.id)).toEqual(members.slice(done).map((m) => m.id));
    expect(all(again).every((m) => m.phase === "checking")).toBe(true);
    expect(rows(s.db)).toEqual(before);
  }
  const last = await takeBatch(s.t, s.lander, "one");
  expect(last.batch).toEqual([]);
  expect(last.entry).toMatchObject({ id: members[3]?.id, batch_id: leadId, batch_pos: 3 });
  // With none open the key is gone.
  await land(s.t, s.lander, members[3] as Json, 3);
  const profile = await get(s.t, s.t.alex, "/profiles/web");
  const body = { repo: "web", key: "one", batch: true, allowed: allowed(profile) };
  await expectError(await post(s.t, s.lander, "/queue/claim", body), 410, "work.run_gone");
});

test("c4: a claim after the leases expired takes all open members together, intent ones as unknown", async () => {
  const s = await stand(4);
  const r = await takeBatch(s.t, s.lander, "one");
  const [lead, m1, m2, m3] = all(r) as [Json, Json, Json, Json];
  await land(s.t, s.lander, lead, 0);
  await ok(step(s.t, s.lander, m1, "intent-1", intent("b", "c", 0)));
  await ok(step(s.t, s.lander, m3, "intent-3", intent("d", "e", 0)));
  s.t.srv.clock.advance(LEASE_OVER);
  const rescuer = await queueDevice(s.t, "rescuer", 3);
  const got = await takeBatch(s.t, rescuer, "rescue");
  expect(all(got).map((q) => [q.id, q.phase, q.batch_id, q.batch_pos, q.fence])).toEqual([
    [m1.id, "unknown", lead.id, 1, Number(m1.fence) + 1],
    [m2.id, "checking", lead.id, 2, Number(m2.fence) + 1],
    [m3.id, "unknown", lead.id, 3, Number(m3.fence) + 1],
  ]);
  const held = all(got).map((q) => row(s.db, q.id) as Json);
  expect(new Set(held.map((h) => h.device_id)).size).toBe(1);
  expect(row(s.db, lead.id)).toMatchObject({ phase: "done", batch_id: lead.id, batch_pos: 0 });
  // The old fence no longer steps a member; the new one does.
  const stale = await step(s.t, s.lander, m2, "stale", { action: "renew" });
  expect(stale.status).not.toBe(200);
  await ok(step(s.t, rescuer, all(got)[1] as Json, "renew", { action: "renew" }));
});

test("c4: with three of four Done a recovery returns the one open member alone, unknown, in its batch", async () => {
  const s = await stand(4);
  const r = await takeBatch(s.t, s.lander, "one");
  const members = all(r);
  for (let i = 0; i < 3; i++) await land(s.t, s.lander, members[i] as Json, i);
  const last = members[3] as Json;
  await ok(step(s.t, s.lander, last, "intent-3", intent("d", "e", 0)));
  s.t.srv.clock.advance(LEASE_OVER);
  const rescuer = await queueDevice(s.t, "rescuer", 3);
  const got = await takeBatch(s.t, rescuer, "rescue");
  expect(got.batch).toEqual([]);
  expect(got.entry).toMatchObject({
    id: last.id,
    phase: "unknown",
    batch_id: (r.entry as Json).id,
    batch_pos: 3,
  });
});

test("c5: a claim without the flag recovers one member alone and clears its batch columns", async () => {
  const s = await stand(3);
  const r = await takeBatch(s.t, s.lander, "one");
  const [lead, m1, m2] = all(r) as [Json, Json, Json];
  await ok(step(s.t, s.lander, lead, "intent-0", intent("a", "b", 0)));
  s.t.srv.clock.advance(LEASE_OVER);
  const old = await queueDevice(s.t, "old", 3);
  const got = await ok(take(s.t, old, "plain"));
  expect(got.batch).toEqual([]);
  expect(got.entry).toMatchObject({
    id: lead.id,
    phase: "unknown",
    batch_id: null,
    batch_pos: null,
  });
  expect(row(s.db, lead.id)).toMatchObject({ phase: "unknown", batch_id: null, batch_pos: null });
  // The other members keep their batch; the lane is held by the recovered entry.
  expect(row(s.db, m1.id)).toMatchObject({ phase: "checking", batch_id: lead.id, batch_pos: 1 });
  expect(row(s.db, m2.id)).toMatchObject({ phase: "checking", batch_id: lead.id, batch_pos: 2 });
  expect((await ok(take(s.t, old, "more"))).entry).toBeNull();
});

test("c3: a repeat of the key that asks for a batch another way is refused and changes no row", async () => {
  const s = await stand(3);
  const r = await takeBatch(s.t, s.lander, "one");
  expect(all(r)).toHaveLength(3);
  const before = rows(s.db);
  // The batch flag is part of the claim's digest: without it the batch is not handed out.
  await expectError(await take(s.t, s.lander, "one"), 409, "idempotency.key_reused");
  const profile = await get(s.t, s.t.alex, "/profiles/web");
  const plain = { repo: "web", key: "one", allowed: allowed(profile) };
  const replay = "/queue/claim?replay_only=true";
  await expectError(await post(s.t, s.lander, replay, plain), 409, "idempotency.key_reused");
  // Also when one member is left open, which a plain claim would otherwise get back alone.
  const [lead, m1] = all(r) as [Json, Json];
  await land(s.t, s.lander, lead, 0);
  await land(s.t, s.lander, m1, 1);
  await expectError(await take(s.t, s.lander, "one"), 409, "idempotency.key_reused");
  // A plain claim's key repeated with the flag is refused the same way.
  await ok(step(s.t, s.lander, all(r)[2] as Json, "release", { action: "release" }));
  expect((await ok(take(s.t, s.lander, "solo"))).entry).toMatchObject({ batch_id: null });
  const solo = { ...plain, key: "solo", batch: true };
  await expectError(await post(s.t, s.lander, replay, solo), 409, "idempotency.key_reused");
  await expectError(await post(s.t, s.lander, "/queue/claim", solo), 409, "idempotency.key_reused");
  expect((await ok(take(s.t, s.lander, "solo"))).entry).toMatchObject({ batch_id: null });
  expect(rows(s.db).length).toBe(before.length);
});

for (const first of [true, false]) {
  test(`c3: a repeat that ${first ? "drops" : "adds"} the batch flag and changes the allowed list is refused for a single entry`, async () => {
    const s = await stand(2);
    // With batches off a batch claim takes one entry outside any batch.
    await batchMax(s.t, 1);
    const profile = await get(s.t, s.t.alex, "/profiles/web");
    const flag = (on: boolean) => (on ? { batch: true } : {});
    const body = { repo: "web", key: "one", allowed: allowed(profile), ...flag(first) };
    const r = await ok(post(s.t, s.lander, "/queue/claim", body));
    expect(r.entry).toMatchObject({ name: "site#1", batch_id: null, batch_pos: null });
    expect(r.batch).toEqual([]);
    const before = rows(s.db);
    const again = { repo: "web", key: "one", allowed: s.list, ...flag(!first) };
    for (const path of ["/queue/claim", "/queue/claim?replay_only=true"])
      await expectError(await post(s.t, s.lander, path, again), 409, "idempotency.key_reused");
    expect(rows(s.db)).toEqual(before);
    // The same ask with the other allowed list still gets its entry back.
    const same = await ok(post(s.t, s.lander, "/queue/claim", { ...body, allowed: s.list }));
    expect(same.entry).toMatchObject({ id: (r.entry as Json).id });
    expect(rows(s.db)).toEqual(before);
  });
}

test("c4: a recovery leaves a checking member the caller may not act on and takes the rest", async () => {
  // site#3 is built with profile web2: lander allows it, rescuer does not.
  const s = await stand(3, { 3: "web2" });
  const body = { repo: "web", key: "one", allowed: s.list, batch: true };
  const r = await ok(post(s.t, s.lander, "/queue/claim", body));
  expect(names(r)).toEqual(["site#1", "site#2", "site#3"]);
  const [lead, m1, m2] = all(r) as [Json, Json, Json];
  await ok(step(s.t, s.lander, lead, "intent-0", intent("a", "b", 0)));
  s.t.srv.clock.advance(LEASE_OVER);
  const left = row(s.db, m2.id);
  const rescuer = await queueDevice(s.t, "rescuer", 3);
  const got = await takeBatch(s.t, rescuer, "rescue");
  expect(all(got).map((q) => [q.id, q.phase, q.batch_pos])).toEqual([
    [lead.id, "unknown", 0],
    [m1.id, "checking", 1],
  ]);
  // The member left out is untouched: still in its batch, under the old device and fence.
  expect(row(s.db, m2.id)).toEqual(left);
  expect(left).toMatchObject({ phase: "checking", batch_id: lead.id, batch_pos: 2 });
  // The replay of the rescue returns the same members.
  expect(all(await takeBatch(s.t, rescuer, "rescue")).map((q) => q.id)).toEqual([lead.id, m1.id]);
});
