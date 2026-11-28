/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A replica as its readers see it (hitmeup-server tests/replica_flow.rs and
// replica_admission.rs): a subscribed stream follows the owner's creates,
// edits and deletes; the owner's files are listed but not available here;
// both sides can share in one handshake; a message that expired before the
// first pull arrives as a retention tombstone; and joins to a from_join
// replica start at the owner's signed fence.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { close } from "@hitmeup/store";
import { delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { sharedGroup } from "@hitmeup/store/src/project/group-log.ts";
import { groupByName, groupMembers, putGroupMember } from "@hitmeup/store/src/project/groups.ts";
import { openProject } from "@hitmeup/store/src/project/index.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { replicaOf } from "@hitmeup/store/src/project/replica.ts";
import { admission } from "@hitmeup/store/src/project/replica-admission.ts";
import { fedPass } from "../src/fed/pass.ts";
import { getProjectDb, projectPath } from "../src/projects.ts";
import { put } from "./blob-support.ts";
import { accept, fedTeam, invite, listenFed } from "./fed-support.ts";
import { type TestServer, testServer } from "./support.ts";
import { call, type Json, ok, type Team } from "./team.ts";
import { connect, next, subscribe, type Ws } from "./ws.ts";

async function linked(share: unknown = { share: ["#ops"] }): Promise<[Team, Team]> {
  const a = await fedTeam();
  const b = await fedTeam();
  await ok(accept(b, { code: await invite(a, a.alex, share) }));
  return [a, b];
}

const localOf = (t: Team | { srv: TestServer; pid: string }, name: string) => {
  const g = groupByName(getProjectDb(t.srv.state.projects, t.pid), name);
  if (g === null) throw new Error(name);
  return g.id;
};

const idOf = (v: Json) => String((v.message as Json).id);

/** Message `m` of local group `gid` as `token` reads it on `srv`, or null. */
async function read(srv: TestServer, token: string, gid: string, m: string): Promise<Json | null> {
  const v = await ok(call(srv, "GET", `/v1/projects/shop/chats/${gid}/messages`, token));
  return ((v.items ?? []) as Json[]).find((x) => x.id === m) ?? null;
}

/** The bodies of local group `gid` as `token` reads them, oldest first. */
async function bodies(srv: TestServer, token: string, gid: string): Promise<string[]> {
  const v = await ok(call(srv, "GET", `/v1/projects/shop/chats/${gid}/messages`, token));
  return ((v.items ?? []) as Json[])
    .map((m) => [Number(m.seq ?? 0), String(m.body ?? "")] as const)
    .sort((x, y) => x[0] - y[0])
    .map(([, b]) => b);
}

/** Federation passes at `t` until a frame of type `ty` comes (others skipped). */
async function frame(ws: Ws, t: Team, ty: string): Promise<Json> {
  for (let i = 0; i < 20; i++) {
    await fedPass(t.srv.state);
    for (let f = await next(ws, 100); f !== null; f = await next(ws, 100)) {
      if (f.type === ty) return f;
    }
  }
  throw new Error(`no ${ty} frame`);
}

const stop = (...ss: TestServer[]) => {
  for (const s of ss) s.stop();
};

test("a subscribed stream follows the owner's changes", async () => {
  const [a, b] = await linked();
  const ws = await connect(b.srv, b.alex);
  await subscribe(ws, ["project:shop"]);
  const m = idOf(await a.sent(a.alex, { chat: "#ops", body: "v1" }));
  let f = await frame(ws, b, "message.created");
  expect([(f.data as Json).id, (f.data as Json).body]).toEqual([m, "v1"]);
  const path = `/v1/projects/shop/messages/${m}`;
  await ok(call(a.srv, "PATCH", path, a.alex, { body: "v2" }));
  f = await frame(ws, b, "message.edited");
  expect([(f.data as Json).id, (f.data as Json).body]).toEqual([m, "v2"]);
  await ok(call(a.srv, "DELETE", path, a.alex));
  f = await frame(ws, b, "message.deleted");
  expect((f.data as Json).message_id).toBe(m);
  expect(((f.data as Json).deleted as Json).by).toBe("owner");
  const copy = message(getProjectDb(b.srv.state.projects, b.pid), m);
  expect([copy?.deleted_at !== null, copy?.body, copy?.deleted_by]).toEqual([true, null, "owner"]);
  ws.socket.close();
  stop(a.srv, b.srv);
});

test("the owner's files are listed but not available", async () => {
  const [a, b] = await linked();
  const bytes = "# plan\n";
  const sha = createHash("sha256").update(bytes).digest("hex");
  const up = await put(a, a.alex, sha, bytes, "text/markdown", bytes.length);
  expect(up.status < 300).toBe(true);
  const m = idOf(
    await a.sent(a.alex, {
      chat: "#ops",
      body: "plan",
      attachments: [{ name: "plan.md", sha256: sha }],
    }),
  );
  const local = localOf(b, "shop-2-ops");
  await fedPass(b.srv.state);
  const shown = await read(b.srv, b.alex, local, m);
  const files = (shown?.attachments ?? []) as Json[];
  expect(files.length).toBe(1);
  expect([
    files[0]?.name,
    files[0]?.sha256,
    files[0]?.size,
    files[0]?.available,
    files[0]?.remote,
  ]).toEqual(["plan.md", sha, bytes.length, false, true]);
  // Its content is not here.
  expect((await call(b.srv, "GET", `/v1/projects/shop/blobs/${sha}`, b.alex)).status >= 400).toBe(
    true,
  );
  // Deleted at the owner: no files listed.
  await ok(call(a.srv, "DELETE", `/v1/projects/shop/messages/${m}`, a.alex));
  await fedPass(b.srv.state);
  const gone = await read(b.srv, b.alex, local, m);
  expect(gone?.deleted).not.toBeNull();
  expect(gone?.attachments).toEqual([]);
  stop(a.srv, b.srv);
});

test("both sides share in one handshake", async () => {
  const a = await fedTeam();
  const b = await fedTeam();
  await ok(accept(b, { code: await invite(a, a.alex, { share: ["#ops"] }), share: ["#ops"] }));
  // Each side shows the other's #ops, its own maker seated in it.
  for (const [t, peer] of [
    [a, b],
    [b, a],
  ] as const) {
    const db = getProjectDb(t.srv.state.projects, t.pid);
    const local = localOf(t, "shop-2-ops");
    expect(replicaOf(db, local)?.owner_project_id).toBe(peer.pid);
    const alex = principalByName(db, "alex")?.id;
    expect(groupMembers(db, local).some((m) => m.principal_id === alex)).toBe(true);
  }
  // And messages flow both ways.
  const ma = idOf(await a.sent(a.alex, { chat: "#ops", body: "from A" }));
  const mb = idOf(await b.sent(b.alex, { chat: "#ops", body: "from B" }));
  await fedPass(a.srv.state);
  await fedPass(b.srv.state);
  expect((await read(b.srv, b.alex, localOf(b, "shop-2-ops"), ma))?.body).toBe("from A");
  expect((await read(a.srv, a.alex, localOf(a, "shop-2-ops"), mb))?.body).toBe("from B");
  stop(a.srv, b.srv);
});

test("a message expired before the first pull arrives as a retention tombstone", async () => {
  const [a, b] = await linked();
  const local = localOf(b, "shop-2-ops");
  const dir = b.srv.state.config.data_dir;
  const clock = b.srv.clock;
  b.srv.stop();
  const m = idOf(await a.sent(a.alex, { chat: "#ops", body: "short-lived", ttl: "1h" }));
  a.srv.clock.advance(3_600_001);
  clock.advance(3_600_001);
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const ops = groupByName(adb, "ops")?.id ?? "";
  const b2 = testServer(dir, clock);
  listenFed(b2);
  const bdb = getProjectDb(b2.state.projects, b.pid);
  await fedPass(b2.state);
  expect(replicaOf(bdb, local)?.watermark).toBe(sharedGroup(adb, ops)?.head ?? -1);
  const t = message(bdb, m);
  expect([t !== null, t?.deleted_at !== null, t?.body, t?.deleted_by]).toEqual([
    true,
    true,
    null,
    "retention",
  ]);
  stop(a.srv, b2);
});

test("joins to a from_join replica start at the owner's fence", async () => {
  const a = await fedTeam();
  await ok(
    call(a.srv, "POST", "/v1/projects/shop/groups", a.alex, {
      name: "fj",
      history: "from_join",
      members: ["@bob"],
    }),
  );
  const post = async (body: string) => idOf(await a.sent(a.alex, { chat: "#fj", body }));
  await post("before the link");
  const b = await fedTeam();
  await ok(accept(b, { code: await invite(a, a.alex, { share: ["#fj"] }) }));
  let bdb = getProjectDb(b.srv.state.projects, b.pid);
  const local = localOf(b, "shop-2-fj");
  const balex = principalByName(bdb, "alex")?.id ?? "";
  // B's admin (the link's maker) is admitted at A's fence.
  await fedPass(b.srv.state);
  await fedPass(b.srv.state);
  expect(admission(bdb, local, balex)).toBeNull();
  await post("after the link");
  await fedPass(b.srv.state);
  expect(await bodies(b.srv, b.alex, local)).toEqual(["after the link"]);
  expect(groupMembers(bdb, local).some((m) => m.principal_id === balex)).toBe(true);

  // B goes offline; A logs more; B's bob joins the replica meanwhile.
  const path = projectPath(b.srv.state.projects, b.pid);
  const dir = b.srv.state.config.data_dir;
  b.srv.stop();
  const away = await post("while B was away");
  const off = openProject(path, b.pid);
  const bob = principalByName(off, "bob")?.id ?? "";
  putGroupMember(off, local, bob, "member", balex, 1);
  expect(admission(off, local, bob)).toBe("pending");
  close(off);
  const b2 = testServer(dir, b.srv.clock);
  listenFed(b2);
  bdb = getProjectDb(b2.state.projects, b.pid);
  for (let i = 0; i < 3 && admission(bdb, local, bob) !== null; i++) await fedPass(b2.state);
  expect(admission(bdb, local, bob)).toBeNull();
  // Imported after bob's join, logged before it: not his to read.
  expect(message(bdb, away)).not.toBeNull();
  expect(await bodies(b2, b.bob, local)).toEqual([]);
  expect(delivery(bdb, away, bob)).toBeNull();
  const later = await post("after bob joined");
  await fedPass(b2.state);
  expect(await bodies(b2, b.bob, local)).toEqual(["after bob joined"]);
  expect(delivery(bdb, later, bob)).not.toBeNull();
  // Alex, admitted earlier, reads everything since the link.
  expect(await bodies(b2, b.alex, local)).toEqual([
    "after the link",
    "while B was away",
    "after bob joined",
  ]);
  stop(a.srv, b2);
});
