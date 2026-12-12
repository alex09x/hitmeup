/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The landing Queue's fences, policies, recovery and replays
// (hitmeup-server tests/work_queue/fences.rs, no_checks.rs, recovery.rs,
// replay_only.rs).

import { expect, test } from "bun:test";
import { code, create, enroll, key } from "./agent.ts";
import { get, go, post, seat, send, thread, ticket } from "./board.ts";
import { accepted, intent, observed, queueDevice, step, take } from "./queue.ts";
import { allowed, claim, end, endBody, ready, runner, tokenOf } from "./runs.ts";
import { expectError, testServer } from "./support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const entry = async (r: Promise<Response>) => (await ok(r)).entry as Json;
const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");
/** Ticket 2 Ready: one made in a building Request is Ready already. */
async function ready2(t: Team) {
  if ((await get(t, t.alex, "/requests/site/tickets/2")).state !== "ready")
    await ok(go(t, t.alex, 2, "ready"));
}
const unseat = async (t: Team, name: string) =>
  expect((await send(t, "DELETE", t.alex, `/groups/ops/members/${name}`, null)).status).toBe(204);

test("replay checks current group rights before reading the handoff", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const standby = await queueDevice(t, "standby", 3);
  expect((await entry(take(t, a, "take"))).name).toBe("site#1");
  expect(await entry(take(t, standby, "busy"))).toBeNull();
  await unseat(t, "lander");
  expect(await ok(take(t, a, "take"))).toEqual({ entry: null, batch: [] });
  expect((await ticket1(t)).state).toBe("queue");
  await unseat(t, "standby");
  await take(t, a, "new");
  const parked = await ticket1(t);
  expect([parked.state, parked.queue]).toEqual(["accepted", "no_group_device"]);
});

test("the current policy skips an unsupported head and claims the next", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const newer = await ok(
    send(t, "PUT", t.alex, "/profiles/web", { repo: "web", checks: [["true"]] }),
  );
  const newList = allowed(newer);
  await ticket(t, { title: "Second change", criteria: ["it opens"], profile: "web" });
  await ready2(t);
  await accepted(t, 2, b, newList);
  const a = await queueDevice(t, "lander", 2);
  const old = { repo: "web", key: "same-key", allowed: list };
  expect((await entry(post(t, a, "/queue/claim", old))).name).toBe("site#1");
  // Replaying with a different policy never publishes that policy.
  expect(await entry(take(t, a, "same-key"))).toBeNull();
  expect((await ticket1(t)).queue).toBe("checking");
  const second = await entry(take(t, a, "next"));
  expect(second.name).toBe("site#2");
  // The retired receipt must not replace the new policy with the old one.
  await expectError(await post(t, a, "/queue/claim", old), 410, "work.run_gone");
  const parked = await ticket1(t);
  expect([parked.state, parked.queue]).toEqual(["accepted", "no_profile"]);
  await ok(step(t, a, second, "still-current", { action: "renew" }));
  const rev = (await get(t, t.alex, "/requests/site/tickets/2")).rev;
  t.srv.clock.advance(11 * 60_000);
  await expectError(
    await post(t, a, "/queue/claim", { repo: "web", key: "next", allowed: [] }),
    410,
    "work.run_gone",
  );
  const kept = await get(t, t.alex, "/requests/site/tickets/2");
  expect([kept.rev, kept.state]).toEqual([rev, "queue"]);
});

test("an unreported group device keeps an entry eligible", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const standby = await queueDevice(t, "standby", 3);
  const queued = await ticket1(t);
  await unseat(t, "lander");
  for (const k of ["outside", "inside"]) {
    expect(
      await entry(post(t, a, "/queue/claim", { repo: "web", key: k, allowed: [] })),
    ).toBeNull();
    const actual = await ticket1(t);
    expect([actual.rev, actual.state]).toEqual([queued.rev, "queue"]);
    if (k === "outside") await seat(t, "lander");
  }
  expect((await entry(take(t, standby, "matching"))).name).toBe("site#1");
});

test("admission needs a group seat and claim needs the pinned profile", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  await ok(create(t, t.alex, { name: "lander" }));
  const d = await enroll(t.srv, t.name, "lander", await code(t, t.alex, "lander"), key(2));
  const auth = await tokenOf(t, d);
  await ok(send(t, "PUT", t.alex, `/queue/devices/lander/${d.device_id}`, { repo: "web" }));
  const v = await ticket1(t);
  expect([v.state, v.queue]).toEqual(["accepted", "no_group_device"]);
  await seat(t, "lander");
  const wrongCase = [{ ...list[0], profile: "WEB" }];
  const denied = await ok(
    post(t, auth, "/queue/claim", { repo: "web", key: "bad", allowed: wrongCase }),
  );
  expect(denied.entry).toBeNull();
  expect(String(denied.why)).toContain("profile");
  expect((await ticket1(t)).queue).toBe("no_profile");
  expect((await entry(take(t, auth, "good"))).name).toBe("site#1");
});

test("a title change keeps the claim and a live binding cannot be replaced", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = await entry(take(t, a, "take"));
  for (const [name, url] of [
    ["web", "/new.git"],
    ["duplicate", "/srv/git/web.git"],
  ] as const) {
    await expectError(
      await send(t, "PUT", t.alex, `/repos/${name}`, { url, base: "main" }),
      422,
      "work.move_refused",
    );
  }
  const rev = (await ticket1(t)).rev;
  const v = await ok(
    send(t, "PATCH", t.alex, "/requests/site/tickets/1", { if_rev: rev, title: "Renamed" }),
  );
  expect([v.state, v.queue]).toEqual(["queue", "checking"]);
  expect((await ok(step(t, a, q, "intent", intent("a", "b", 0)))).phase).toBe("landing");
});

test("three confirmed refusals wait for a revision-bound retry", async () => {
  const max = 150;
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, bodyChars: max };
  const t = await team(srv);
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = await entry(take(t, a, "take"));
  await ok(step(t, a, q, "intent", intent("a", "b", 0)));
  const pending = await ticket1(t);
  for (const n of [1, 2, 3]) {
    const body = {
      action: "refused",
      base: "a".repeat(40),
      why: "Protected branch refused the update\x1b\n@everyone %builder",
    };
    const v = await ok(step(t, a, q, `refused${n}`, body));
    expect(v.refusals).toBe(n);
    expect(await ok(step(t, a, q, `refused${n}`, body))).toEqual(v);
  }
  const tk = await ticket1(t);
  expect(tk.queue).toBe("refused_person");
  // A paused landing offers the moves that advance or end it, and says what to do.
  expect(tk.actions).toMatchObject({ resume_landing: true, cancel: true, supersede: true });
  expect(String(tk.next_step)).toContain("Resume landing");
  expect(tk.queue_problem).toBe("Protected branch refused the update ＠everyone ％builder");
  expect(tk.rev).toBe(Number(pending.rev) + 1);
  expect(await entry(take(t, a, "idle"))).toBeNull();
  const path = "/requests/site/tickets/1/move";
  await expectError(
    await post(t, t.alex, path, { to: "queue", if_rev: pending.rev }),
    409,
    "work.stale",
  );
  const note = "Защиту исправили. ".repeat(10);
  const resumed = await ok(post(t, t.alex, path, { to: "queue", if_rev: tk.rev, note }));
  expect(((resumed.log as Json[]).at(-1) as Json).note).toBe(note.trim());
  const posts = await thread(t, t.alex, resumed.thread_id);
  const retry = String(posts.find((s) => s.includes("Retry requested")));
  expect(retry.endsWith("…") && [...retry].length <= max).toBe(true);
  const again = await entry(take(t, a, "again"));
  expect(again.head).toBe((q.source as Json).head);
  expect(again.phase).toBe("unknown");
});

test("a person supersedes a landing paused after three refusals", async () => {
  const t = await team(testServer());
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = await entry(take(t, a, "take"));
  await ok(step(t, a, q, "intent", intent("a", "b", 0)));
  for (const n of [1, 2, 3]) {
    const body = { action: "refused", base: "a".repeat(40), why: "Protected branch" };
    await ok(step(t, a, q, `refused${n}`, body));
  }
  const tk = await ticket1(t);
  const path = "/requests/site/tickets/1/move";
  const ended = await ok(post(t, t.alex, path, { to: "superseded", if_rev: tk.rev }));
  expect(ended.state).toBe("superseded");
});

async function bareBuilt(t: Team): Promise<[Json, unknown, string]> {
  await ready(t);
  const bare = await ok(send(t, "PUT", t.alex, "/profiles/bare", { repo: "web", checks: [] }));
  await ticket(t, { title: "Bare change", criteria: ["it opens"], profile: "bare" });
  await ready2(t);
  const list = allowed(bare);
  const [b] = await runner(t, "builder", 1);
  const h = await ok(claim(t, b, "build", list));
  const body = endBody(h.run as Json, "end", 0);
  (body.result as Json).checks = [];
  await ok(post(t, b, `/runs/${String((h.run as Json).id)}/end`, body));
  return [bare, list, b];
}

test("a profile with no checks is built, reviewed and landed without checks", async () => {
  const t = await team();
  const [bare, list] = await bareBuilt(t);
  expect(bare.checks).toEqual([]);
  const shown = await get(t, t.alex, "/profiles/bare");
  expect([shown.checks, shown.sha256]).toEqual([[], bare.sha256]);
  // More than the most is still refused.
  const many = Array.from({ length: 11 }, () => ["true"]);
  await expectError(
    await send(t, "PUT", t.alex, "/profiles/bare", { repo: "web", checks: many }),
    400,
    "request.invalid",
  );
  let built = await get(t, t.alex, "/requests/site/tickets/2");
  expect(built.state).toBe("review");
  expect((((built.runs as Json[])[0] as Json).facts as Json).checks).toEqual([]);
  const words = await thread(t, t.alex, built.thread_id);
  expect(
    words.some((l) => l.includes("Running → Review") && l.includes("no checks in its profile")),
  ).toBe(true);
  // Accepted, the Queue is offered the Run's own (empty) checks and lands the very commit on them.
  built = await ok(go(t, t.alex, 2, "accepted"));
  const a = await queueDevice(t, "lander", 2);
  const q = await entry(post(t, a, "/queue/claim", { repo: "web", key: "take", allowed: list }));
  expect(q.name).toBe("site#2");
  const source = q.source as Json;
  const own = source.checked as Json;
  expect(own.run).toBe(((built.runs as Json[])[0] as Json).id);
  expect(own.checks).toEqual([]);
  const land = {
    action: "intent",
    old: source.base,
    head: source.head,
    checks: [],
    checked_by: own.run,
  };
  expect((await ok(step(t, a, q, "intent", land))).phase).toBe("landing");
  const head = String(source.head)[0] ?? "";
  expect((await ok(step(t, a, q, "seen", observed(head, true)))).state).toBe("done");
});

test("on a moved base a clean merge lands on no checks", async () => {
  const t = await team();
  const [, list] = await bareBuilt(t);
  await ok(go(t, t.alex, 2, "accepted"));
  const a = await queueDevice(t, "lander", 2);
  const q = await entry(post(t, a, "/queue/claim", { repo: "web", key: "take", allowed: list }));
  // The Queue merged onto a newer base and ran the profile's no checks.
  const merged = { action: "intent", old: "c".repeat(40), head: "d".repeat(40), checks: [] };
  expect((await ok(step(t, a, q, "intent", merged))).phase).toBe("landing");
  expect((await ok(step(t, a, q, "seen", observed("d", true)))).state).toBe("done");
});

test("an intent replay after seat loss returns only landing data", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = await entry(take(t, a, "take"));
  await ok(step(t, a, q, "intent", intent("a", "b", 0)));
  await unseat(t, "lander");
  const resumed = await entry(take(t, a, "take"));
  expect([resumed.id, resumed.head]).toEqual([q.id, "b".repeat(40)]);
  for (const k of ["ticket_id", "name", "title", "source", "profile"])
    expect(resumed[k]).toBeUndefined();
  expect((await ok(step(t, a, resumed, "found", observed("b", true)))).state).toBe("done");
});

// An unavailable base diff goes to the lead before any person (basediff#2); with no
// coordinator agent the Ticket waits for the lead.
test("an incomplete recheck with red checks keeps the candidate for the lead", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const a = await queueDevice(t, "lander", 2);
  const q = await entry(take(t, a, "take"));
  const red = { ...intent("b", "c", 1), action: "recheck", conflicts: null };
  expect((await ok(step(t, a, q, "red-recheck", red))).state).toBe("review");
  const tk = await ticket1(t);
  expect(tk.waits).toBe("lead");
  const run0 = (tk.runs as Json[])[0] as Json;
  expect(run0.head_sha).toBe("c".repeat(40));
  expect((((run0.facts as Json).checks as Json[])[0] as Json).exit).toBe(1);
});

async function replayCheck(t: Team, who: string, kind: string, field: string, body: Json) {
  const path = `/${kind}/claim`;
  const recovery = `${path}?replay_only=true`;
  expect((await ok(post(t, who, recovery, body)))[field]).toBeNull();
  const first = (await ok(post(t, who, path, body)))[field] as Json;
  expect(["string", "number"]).toContain(typeof first.id);
  const saved = (await ok(post(t, who, recovery, body)))[field] as Json;
  expect([saved.id, saved.fence]).toEqual([first.id, first.fence]);
}

test("recovery only checks existing build and queue receipts", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  const body = { key: "b", machine: "studio", allowed: list };
  await replayCheck(t, b, "runs", "run", body);
  const h = await ok(post(t, b, "/runs/claim", body));
  await ok(end(t, b, h.run as Json, "end", 0));
  await ok(go(t, t.alex, 1, "accepted"));
  const q = await queueDevice(t, "lander", 2);
  await replayCheck(t, q, "queue", "entry", { key: "q", repo: "web", allowed: list });
});
