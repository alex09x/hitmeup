/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where the board lives and who sees it there, and when a Run is live
// (hitmeup-server tests/work_places.rs and work_runs_live.rs).

import { expect, test } from "bun:test";
import { work } from "@hitmeup/proto";
import { sharedGroup } from "@hitmeup/store/src/project/group-log.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { links } from "@hitmeup/store/src/project/links.ts";
import { getProjectDb } from "../src/projects.ts";
import { code, enroll, key } from "./agent.ts";
import { BASE, get, go, post, reqMove, send, thread } from "./board.ts";
import { accept, fedTeam, invite } from "./fed-support.ts";
import {
  allowed,
  claim,
  end,
  ready,
  renew,
  runner,
  runnerDevice,
  tokenOf,
  webProfile,
} from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";
import { connect, recv, silent, subscribe } from "./ws.ts";

const GONE = [410, "work.run_gone"] as const;
const message = (e: Json) => String((e.error as Json).message);

/** Request `c` in `chat`, taken to Building by alex. */
async function built(t: Team, chat: string, c: string) {
  await ok(
    post(t, t.alex, "/requests", { chat, title: "Old work", code: c, text: "A private brief." }),
  );
  await ok(reqMove(t, t.alex, c, "shaping"));
  const rev = (await get(t, t.alex, `/requests/${c}`)).rev;
  await ok(send(t, "PUT", t.alex, `/requests/${c}/spec`, { spec: "Goal: old.", if_rev: rev }));
  await ok(reqMove(t, t.alex, c, "building"));
}

test("who joined later does not see what was on the board before", async () => {
  const t = await team();
  await ok(post(t, t.alex, "/groups", { name: "fj", history: "from_join", members: ["@bob"] }));
  await webProfile(t);
  await built(t, "#fj", "old");
  await ok(post(t, t.alex, "/requests/old/tickets", { title: "Secret step" }));
  // carol gets a seat now: nothing of `old` is there for her.
  await ok(send(t, "PUT", t.alex, "/groups/fj/members/carol", { role: "member" }));
  for (const path of ["/requests/old", "/requests/old/tickets/1"]) {
    await expectError(
      await call(t.srv, "GET", `${BASE}${path}`, t.carol),
      404,
      "address.not_found",
    );
  }
  expect((await get(t, t.carol, "/board")).requests).toEqual([]);
  expect((await get(t, t.carol, "/requests")).items).toEqual([]);
  expect((await get(t, t.carol, "/waiting")).items).toEqual([]);
  // A Ticket written now under the old Request stays with its Request.
  await ok(post(t, t.alex, "/requests/old/tickets", { title: "Later step" }));
  await expectError(
    await call(t.srv, "GET", `${BASE}/requests/old/tickets/2`, t.carol),
    404,
    "address.not_found",
  );
  // bob was there before: he sees it all.
  expect(((await get(t, t.bob, "/requests/old")).tickets as Json[]).length).toBe(2);
  // A Request written after her seat is hers to see; a blocker of it is counted, not named.
  await built(t, "#fj", "new");
  await ok(post(t, t.alex, "/requests/new/tickets", { title: "Open step", blocked_by: ["old#1"] }));
  let mine = await get(t, t.carol, "/requests/new/tickets/1");
  expect([mine.blocked_by, mine.blocked_by_hidden]).toEqual([[], 1]);
  const bobs = await get(t, t.bob, "/requests/new/tickets/1");
  expect(((bobs.blocked_by as Json[])[0] as Json).name).toBe("old#1");
  const e = await expectError(
    await post(t, t.carol, "/requests/new/tickets/1/move", { to: "ready", if_rev: mine.rev }),
    409,
    "work.blocked",
  );
  expect(message(e)).toContain("not shown to you");
  expect(message(e)).not.toContain("old#1");
  // A Ticket made after her seat under the old Request is not named either.
  await ok(
    post(t, t.alex, "/requests/new/tickets", { title: "Second open step", blocked_by: ["old#2"] }),
  );
  mine = await get(t, t.carol, "/requests/new/tickets/2");
  expect([mine.blocked_by, mine.blocked_by_hidden]).toEqual([[], 1]);
  const board = JSON.stringify(await get(t, t.carol, "/board"));
  expect(board).not.toContain("Secret step");
  expect(board).not.toContain('"code":"old"');
  const blocker = await get(t, t.alex, "/requests/old/tickets/1");
  await ok(
    post(t, t.alex, "/requests/old/tickets/1/move", { to: "superseded", if_rev: blocker.rev }),
  );
  const waiting = await get(t, t.carol, "/requests/new/tickets/1");
  expect(waiting.waits).toBe("person");
  expect(String(waiting.wait_reason)).toContain("a Ticket that is not shown to you");
  expect(JSON.stringify(waiting)).not.toContain("old#1");
  const lines = await thread(t, t.carol, waiting.thread_id);
  expect(lines.some((l) => l.includes("a Ticket that is not shown to you"))).toBe(true);
  expect(lines.every((l) => !l.includes("old#1"))).toBe(true);
  const edited = await ok(
    send(t, "PATCH", t.carol, "/requests/new/tickets/1", { if_rev: waiting.rev, blocked_by: [] }),
  );
  expect([edited.state, edited.waits, edited.note]).toEqual(["backlog", null, null]);
});

test("the board is never in a group shared with another project", async () => {
  const a = await fedTeam("shop");
  const b = await fedTeam("home");
  await ok(post(a, a.alex, "/requests", { chat: "#ops", title: "Site" }));
  await ok(post(a, a.alex, "/groups", { name: "dev", members: ["@bob"] }));
  // A group with work on it is not shared: the link is not made.
  let c = await invite(a, a.alex, { share: ["#ops"] });
  expect((await accept(b, { code: c })).ok).toBe(false);
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const ops = groupByName(adb, "ops");
  expect(ops === null ? "missing" : sharedGroup(adb, ops.id)).toBeNull();
  expect(links(adb)).toEqual([]);
  // A shared group takes no work.
  c = await invite(a, a.alex, { share: ["#dev"] });
  await ok(accept(b, { code: c }));
  const e = await expectError(
    await post(a, a.alex, "/requests", { chat: "#dev", title: "Over the link" }),
    422,
    "work.move_refused",
  );
  expect(message(e)).toContain("not shared");
  expect(((await get(a, a.alex, "/requests")).items ?? []).length).toBe(1);
});

test("a stream that follows the group is told of each change", async () => {
  const t = await team();
  const bob = await connect(t.srv, t.bob);
  await subscribe(bob, ["chat:shop/#ops"]);
  // dave follows the whole project, but has no seat in #ops.
  const dave = await connect(t.srv, t.dave);
  await subscribe(dave, ["project:shop"]);
  const made = await ok(post(t, t.alex, "/requests", { chat: "#ops", title: "Site" }));
  expect((await recv(bob)).type).toBe("message.created");
  const item = await recv(bob);
  expect(item.type).toBe("work.updated");
  const data = item.data as Json;
  expect([data.kind, data.name, data.state, data.rev, data.id]).toEqual([
    "request",
    "site",
    "inbox",
    1,
    made.id,
  ]);
  await ok(reqMove(t, t.alex, "site", "shaping"));
  expect((await recv(bob)).type).toBe("message.created");
  expect(((await recv(bob)).data as Json).state).toBe("shaping");
  await silent(dave);
});

const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");

test("receipts bind their inputs and device", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const d = await runnerDevice(t, "builder", 1);
  const tok = await tokenOf(t, d);
  const other = await tokenOf(
    t,
    await enroll(t.srv, t.name, "builder", await code(t, t.alex, "builder"), key(2)),
  );
  await ok(send(t, "PUT", t.alex, `/runners/builder/${d.device_id}`, {}));
  const run = (await ok(claim(t, tok, "claim", list))).run as Json;
  expect(run.mode).toBeUndefined();
  const different = { key: "claim", machine: "different", allowed: list };
  await expectError(await post(t, tok, "/runs/claim", different), 409, "idempotency.key_reused");
  const first = await ok(end(t, tok, run, "end", 0));
  await expectError(await end(t, other, run, "end", 0), ...GONE);
  await expectError(await end(t, tok, run, "end", 1), 409, "idempotency.key_reused");
  await ok(send(t, "PATCH", t.alex, "/agents/builder", { capabilities: [], roles: [] }));
  await ok(send(t, "PUT", t.alex, "/groups/ops/members/builder", { role: "reader" }));
  expect(await ok(end(t, tok, run, "end", 0))).toEqual(first);
  await ok(call(t.srv, "DELETE", `${BASE}/groups/ops/members/builder`, t.alex));
  expect(await ok(end(t, tok, run, "end", 0))).toEqual(first);
});

test("revoking the authentication device releases its run", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [tok, device] = await runner(t, "builder", 1);
  const h = await ok(claim(t, tok, "claim", list));
  expect(
    (await call(t.srv, "DELETE", `${BASE}/agents/builder/devices/${device}`, t.alex)).status,
  ).toBe(204);
  expect((await get(t, t.alex, "/runners")).items).toEqual([]);
  expect((await ticket1(t)).state).toBe("ready");
  expect((await get(t, t.alex, `/runs/${String((h.run as Json).id)}`)).state).toBe("retired");
});

test("only the device that claimed a run keeps and ends it, and only in time", async () => {
  const t = await team();
  const profile = await ready(t);
  // What the server keeps as the digest is what a Runner makes again from its hand-off.
  expect(profile.sha256).toBe(work.profileDigest("web", 1, "web", [["true"]], 900));
  const d = await runnerDevice(t, "builder", 1);
  let tok = await tokenOf(t, d);
  const list = allowed(profile);
  const run = (await ok(claim(t, tok, "k1", list))).run as Json;
  // Another device of the same agent: not its Run, by any call.
  const tok2 = await tokenOf(
    t,
    await enroll(t.srv, t.name, "builder", await code(t, t.alex, "builder"), key(2)),
  );
  await expectError(await renew(t, tok2, run), ...GONE);
  await expectError(await end(t, tok2, run, "x", 0), ...GONE);
  await expectError(await claim(t, tok2, "k1", list), ...GONE);
  expect((await ticket1(t)).state).toBe("running");
  // A newer session of the device that claimed it takes the Run over.
  await ok(renew(t, await tokenOf(t, d), run));
  // Past the time its claim holds, before any sweep came by: nothing brings it back.
  t.srv.clock.advance(11 * 60_000);
  tok = await tokenOf(t, d);
  await expectError(await renew(t, tok, run), ...GONE);
  await expectError(await end(t, tok, run, "late", 0), ...GONE);
  expect((await ticket1(t)).state).toBe("running");
  await expectError(await claim(t, tok, "k1", list), ...GONE);
  // A new key: the overdue Run is retired first, and the Ticket is taken.
  expect(((await ok(claim(t, tok, "k2", list))).run as Json).fence).toBe(2);
  const old = await get(t, t.alex, `/runs/${String(run.id)}`);
  // What the late end said was kept with the Run, for a person.
  expect([old.state, old.head_sha]).toEqual(["expired", "b".repeat(40)]);
});

test("a revoked device and an agent without its seat lose the run at once", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [tok, device] = await runner(t, "builder", 1);
  const run = (await ok(claim(t, tok, "k1", list))).run as Json;
  const path = `/runners/builder/${device}`;
  await ok(call(t.srv, "DELETE", `${BASE}${path}`, t.alex));
  // In the revoke itself: the Run is over, the Ticket is Ready again (not as a failure), with a line.
  let tk = await ticket1(t);
  expect([tk.state, tk.waits]).toEqual(["ready", null]);
  expect((await get(t, t.alex, `/runs/${String(run.id)}`)).state).toBe("retired");
  expect((await thread(t, t.alex, tk.thread_id)).at(-1)).toContain(
    "its device may not run any more",
  );
  // Allowed again: the old Run does not come back.
  await ok(send(t, "PUT", t.alex, path, {}));
  await expectError(await renew(t, tok, run), ...GONE);
  await expectError(await end(t, tok, run, "e1", 0), ...GONE);
  expect((await ticket1(t)).state).toBe("ready");
  const second = (await ok(claim(t, tok, "k2", list))).run as Json;
  expect(second.fence).toBe(2);
  // The agent loses its seat in the group of the Ticket: its next renewal ends the Run.
  await ok(call(t.srv, "DELETE", `${BASE}/groups/ops/members/builder`, t.alex));
  await expectError(await renew(t, tok, second), ...GONE);
  tk = await ticket1(t);
  expect([tk.state, tk.waits]).toEqual(["ready", null]);
  expect((tk.log as Json[]).some((e) => e.op === "run_retired")).toBe(true);
  // Runs taken away are not failures; an agent with no seat sees no Ticket.
  expect((await ok(claim(t, tok, "k3", list))).run).toBeNull();
});

test("an end answers the same again and a stuck ticket starts on a person's word", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [tok] = await runner(t, "builder", 1);
  // Three Runs with no green result: the Ticket waits for the lead.
  let last: Json = {};
  for (const n of [1, 2, 3]) {
    const run = (await ok(claim(t, tok, `k${n}`, list))).run as Json;
    expect(run.fence).toBe(n);
    last = await ok(end(t, tok, run, `e${n}`, 1));
  }
  expect([last.ticket_state, last.waits]).toEqual(["ready", "lead"]);
  // A fourth claim gets nothing; an edit is not the word that starts it.
  expect((await ok(claim(t, tok, "k4", list))).run).toBeNull();
  let tk = await ticket1(t);
  await ok(
    send(t, "PATCH", t.alex, "/requests/site/tickets/1", {
      title: "Write the page, again",
      if_rev: tk.rev,
    }),
  );
  tk = await ticket1(t);
  expect([tk.state, tk.waits]).toEqual(["ready", "lead"]);
  expect((await ok(claim(t, tok, "k4", list))).run).toBeNull();
  // A person starts it again, on the revision that was read.
  const stale = { to: "ready", if_rev: Number(tk.rev) - 1 };
  await expectError(
    await post(t, t.alex, "/requests/site/tickets/1/move", stale),
    409,
    "work.stale",
  );
  await ok(go(t, t.alex, 1, "ready"));
  expect((await ticket1(t)).waits).toBeNull();
  const run = (await ok(claim(t, tok, "k4", list))).run as Json;
  expect(run.fence).toBe(4);
  // Green: Review. The answer is kept with the Run.
  const done = await ok(end(t, tok, run, "e4", 0));
  expect(done.ticket_state).toBe("review");
  expect(((done.run as Json).facts as Json).mode).toBeUndefined();
  expect((await thread(t, t.alex, tk.thread_id)).at(-1)).toContain("checks passed");
  // The Ticket moves on; the same end, asked again, says what it said then. Another key ends nothing.
  await ok(go(t, t.alex, 1, "accepted"));
  expect(await ok(end(t, tok, run, "e4", 0))).toEqual(done);
  await expectError(await end(t, tok, run, "e5", 1), ...GONE);
  expect((await ticket1(t)).state).toBe("accepted");
  expect((await get(t, t.alex, `/runs/${String(run.id)}`)).state).toBe("done");
  // A Ticket that is Ready and waits for nobody is not "started again".
  await ok(go(t, t.alex, 1, "review"));
  await ok(go(t, t.alex, 1, "ready"));
  await expectError(await go(t, t.alex, 1, "ready"), 422, "work.move_refused");
});
