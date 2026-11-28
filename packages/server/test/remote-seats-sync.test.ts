/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Remote seats kept in step (hitmeup-server tests/remote_seats_sync.rs):
// the send's audience (its limit and the 201's counts) includes remote
// members; collecting answers there is refused for now; an owner that
// cleared seats gets a new list though the roster didn't change, and a
// refused list is retried until taken; a malformed signed list changes
// nothing; only people delegate and approve, on the link the seat was
// listed on.

import { expect, test } from "bun:test";
import type { Limits } from "@hitmeup/proto";
import { fedKeyCurrent } from "@hitmeup/store/src/project/fed-keys.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import { replicaOf } from "@hitmeup/store/src/project/replica.ts";
import { seatPublisher } from "@hitmeup/store/src/project/replica-seats.ts";
import { remoteAudience, seatState } from "@hitmeup/store/src/project/seat-reads.ts";
import { fedPass } from "../src/fed/pass.ts";
import { getProjectDb } from "../src/projects.ts";
import { agent, session } from "./agent.ts";
import { accept, fed, fedTeam, invite } from "./fed-support.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team } from "./team.ts";
import { connect, next, subscribe } from "./ws.ts";

const SEATS = "/v1/projects/shop/links/home/seats";

const delegate = (a: Team, max: number, approval?: string) =>
  ok(
    call(a.srv, "POST", SEATS, a.alex, {
      group: "#ops",
      max_seats: max,
      ...(approval === undefined ? {} : { approval }),
    }),
  );

/** Federation passes on both servers (B pulls, sends its list; A answers). */
async function pass(a: Team, b: Team, n = 1): Promise<void> {
  for (let i = 0; i < n; i++) {
    await fedPass(b.srv.state);
    await fedPass(a.srv.state);
  }
}

/** shop (A) and home (B), linked over #ops, B's bob joined its replica. */
async function linked(limits: Partial<Limits> = {}): Promise<[Team, Team, string]> {
  const a = await fedTeam("shop", { limits });
  const b = await fedTeam("home");
  await ok(accept(b, { code: await invite(a, a.alex, { share: ["#ops"] }) }));
  await b.join("shop-ops", "bob", "member");
  const ops = groupByName(getProjectDb(a.srv.state.projects, a.pid), "ops")?.id ?? "";
  return [a, b, ops];
}

/** linked, with B's alex and bob seated under A's delegation of 5. */
async function seated(limits: Partial<Limits> = {}): Promise<[Team, Team, string]> {
  const [a, b, ops] = await linked(limits);
  await delegate(a, 5);
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  await pass(a, b, 2);
  expect(remoteAudience(adb, ops).length).toBe(2);
  return [a, b, ops];
}

/** B's seat publisher for its replica of A's #ops. */
function publisher(b: Team) {
  const bdb = getProjectDb(b.srv.state.projects, b.pid);
  const local = groupByName(bdb, "shop-ops")?.id ?? "";
  const r = replicaOf(bdb, local);
  if (r === null) throw new Error("no replica");
  return () => seatPublisher(bdb, { owner: r.owner_project_id, gid: r.group_id }, r.link_id);
}

const stop = (...ts: Team[]) => {
  for (const t of ts) t.srv.stop();
};

test("the audience and its limit count remote members", async () => {
  const [a, b, ops] = await seated({ fanout: 4 });
  // bob and carol here, alex and bob of home there.
  const r = await a.sent(a.alex, { chat: "#ops", body: "@home/bob please deploy" });
  expect([r.recipients, r.quiet]).toEqual([4, 3]);
  const woken = (r.notified as Json[])[0];
  expect([woken?.remote, woken?.reason]).toEqual([true, "mentioned"]);
  // Collecting answers would miss the remote members: refused for now.
  await expectError(
    await a.send(a.alex, { chat: "#ops", body: "@bob ok?", collect: "5m" }),
    400,
    "feature.unavailable",
  );
  // One more remote member: five, over the limit of four.
  await b.join("shop-ops", "carol", "member");
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  await pass(a, b, 2);
  expect(remoteAudience(adb, ops).length).toBe(3);
  await expectError(await a.send(a.alex, { chat: "#ops", body: "hello" }), 413, "limits.fanout");
  stop(a, b);
});

test("a cleared seat set gets a new list retried until taken", async () => {
  const [a, b, ops] = await seated();
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const p = publisher(b);
  // B records A's acceptance of its first list after A seats it.
  expect(p()?.acked_epoch).toBeGreaterThanOrEqual(1);
  // A tightens below the seats held: all go; A's new seat generation asks for a new list, over the limit, refused, kept.
  await delegate(a, 1);
  expect(remoteAudience(adb, ops)).toEqual([]);
  await pass(a, b, 2);
  expect(p()?.pending?.epoch).toBe(2);
  expect(remoteAudience(adb, ops)).toEqual([]);
  // A grants room again: the same list (epoch 2) is taken, and acknowledged.
  await delegate(a, 5);
  await pass(a, b, 2);
  expect(remoteAudience(adb, ops).length).toBe(2);
  expect(p()?.acked_epoch).toBeGreaterThanOrEqual(2);
  stop(a, b);
});

test("a refused list gives way when the roster shrinks", async () => {
  const [a, b, ops] = await linked();
  // Room for one: B's list of two is refused, and kept in flight.
  await delegate(a, 1);
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const p = publisher(b);
  await pass(a, b, 2);
  const first = p()?.pending?.epoch;
  expect(first).toBeDefined();
  expect(remoteAudience(adb, ops)).toEqual([]);
  // Bob leaves B's replica: a fresh list of one, under a higher epoch, is taken without A raising its limit.
  await b.leave("shop-ops", "bob");
  await pass(a, b, 2);
  expect(remoteAudience(adb, ops).length).toBe(1);
  expect(p()?.pending).toBeNull();
  expect(p()?.acked_epoch ?? 0).toBeGreaterThan(first ?? 0);
  stop(a, b);
});

test("an owner admin approves waiting seats", async () => {
  const [a, b, ops] = await linked();
  await delegate(a, 5, "owner");
  const path = `${SEATS}/ops`;
  const waiting = async () => ((await ok(a.get(a.alex, path))).items ?? []) as Json[];
  await pass(a, b, 2);
  const w = await waiting();
  expect(w.length).toBe(2);
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  expect(remoteAudience(adb, ops)).toEqual([]);
  // Each by the name its seat list gives.
  for (const s of w) expect(String(s.name)).not.toBe("");
  const one = w[0] ?? {};
  const body = {
    principal: one.principal,
    grant_epoch: one.grant_epoch,
    approval_gen: one.approval_gen,
  };
  // People only; an approval of another generation finds nothing.
  await expectError(
    await call(a.srv, "POST", `${path}/approve`, a.bob, body),
    403,
    "scope.forbidden",
  );
  const stale = { ...body, approval_gen: Number(one.approval_gen) + 1 };
  await expectError(
    await call(a.srv, "POST", `${path}/approve`, a.alex, stale),
    404,
    "address.not_found",
  );
  await ok(call(a.srv, "POST", `${path}/approve`, a.alex, body));
  expect(remoteAudience(adb, ops).length).toBe(1);
  expect((await waiting()).length).toBe(1);
  stop(a, b);
});

/** The (kind, name) pairs of B's copy of A's directory, as B's group view shows them. */
async function directoryAtB(b: Team): Promise<string[]> {
  const v = await ok(b.get(b.alex, "/v1/projects/home/groups/shop-ops"));
  return ((v.directory ?? []) as Json[]).map((m) => `${String(m.kind)}:${String(m.name)}`).sort();
}

test("the directory reaches the replica and follows seat changes", async () => {
  const [a, b] = await seated();
  await pass(a, b);
  expect(await directoryAtB(b)).toEqual([
    "human:alex",
    "human:bob",
    "human:carol",
    "remote:alex",
    "remote:bob",
  ]);
  // B's alex follows the project on the stream.
  const ws = await connect(b.srv, b.alex);
  await subscribe(ws, ["project:home"]);
  // Carol leaves A's #ops; no message follows: her leaving is logged by itself, reaches B, and B's socket learns of it.
  await a.leave("ops", "carol");
  await pass(a, b);
  const d = await directoryAtB(b);
  expect([d.length, d.includes("human:carol")]).toEqual([4, false]);
  let f: Json | null = null;
  for (let x = await next(ws, 500); x !== null; x = await next(ws, 500)) {
    if (x.type === "group.directory") {
      f = x;
      break;
    }
  }
  const names = (((f?.data as Json)?.directory ?? []) as Json[]).map((m) => m.name);
  expect(f).not.toBeNull();
  expect(names).not.toContain("carol");
  ws.socket.close();
  stop(a, b);
});

test("malformed seat lists change nothing and only people delegate", async () => {
  const [a, b, ops] = await seated();
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const link = activeLink(adb, b.pid);
  if (link === null) throw new Error("no link");
  const before = seatState(adb, link.id, ops);
  if (before === null) throw new Error("no seat state");
  // Signed by B's own key: still refused unless `seats` is a list.
  const k = fedKeyCurrent(getProjectDb(b.srv.state.projects, b.pid));
  if (k === null) throw new Error("no key");
  for (const seats of [undefined, null, "all", { id: "x" }]) {
    const body: Json = { from: b.pid, epoch: before.list_epoch + 10 };
    if (seats !== undefined) body.seats = seats;
    await expectError(
      await fed(a, `groups/${ops}/seats`, body, k.key_id, k.secret),
      400,
      "request.invalid",
    );
  }
  expect(remoteAudience(adb, ops).length).toBe(2);
  expect(seatState(adb, link.id, ops)).toEqual(before);
  // An agent of the owner, with a valid token, can't delegate.
  const d = await agent(a, a.alex, "bot", 9);
  const token = String((await session(a.srv, d)).token);
  await expectError(
    await call(a.srv, "POST", SEATS, token, { group: "#ops", max_seats: 50 }),
    403,
    "scope.forbidden",
  );
  expect(seatState(adb, link.id, ops)).toEqual(before);
  stop(a, b);
});

test("an approval names the link its seat was listed on", async () => {
  const [a, b, ops] = await linked();
  await delegate(a, 5, "owner");
  const byAlias = `${SEATS}/ops`;
  await pass(a, b, 2);
  const listed = await ok(a.get(a.alex, byAlias));
  expect((listed.items ?? []).length).toBe(2);
  const link = String(listed.link);
  const one = (listed.items ?? [])[0] ?? {};
  const body = {
    principal: one.principal,
    grant_epoch: one.grant_epoch,
    approval_gen: one.approval_gen,
  };
  // The link is revoked and made again under the same alias.
  await ok(call(a.srv, "DELETE", "/v1/projects/shop/links/home", a.alex));
  await ok(accept(b, { code: await invite(a, a.alex, { share: ["#ops"] }) }));
  expect((await ok(a.get(a.alex, byAlias))).link).not.toBe(link);
  // By the listed link: THAT LINK is gone (the refusal names it); nothing is approved.
  const e = await expectError(
    await call(a.srv, "POST", `/v1/projects/shop/links/${link}/seats/ops/approve`, a.alex, body),
    404,
    "address.not_found",
  );
  expect(String(e.error.message)).toContain(`link ${link}`);
  expect(remoteAudience(getProjectDb(a.srv.state.projects, a.pid), ops)).toEqual([]);
  stop(a, b);
});
