/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Foreign principals, shared directories and held imported wakes
// (hitmeup-server tests/foreign_principals.rs, directory_consistency.rs and
// held_wake_notice.rs): remote and A2A principals get nothing by accident;
// a send resolves against the directory revision it took, monotonically; a
// `group.directory` frame follows the read boundary of the group's
// messages; a promoted held wake is a notice on a connected inbox.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalJson, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { directoryRev } from "@hitmeup/store/src/project/group-directory.ts";
import {
  groupByName,
  groupMembers,
  putGroupMember,
  removeGroupMember,
} from "@hitmeup/store/src/project/groups.ts";
import { insertLink, type Link } from "@hitmeup/store/src/project/links.ts";
import { type NewMessage, sendMessageOnce } from "@hitmeup/store/src/project/messages.ts";
import {
  insertForeignPrincipal,
  principal,
  principalByName,
} from "@hitmeup/store/src/project/principals.ts";
import {
  applyPage,
  applyPageLimited,
  type Incoming,
} from "@hitmeup/store/src/project/replica-apply.ts";
import { project as projectById } from "@hitmeup/store/src/server/projects.ts";
import { fedPass } from "../src/fed/pass.ts";
import { groupChat } from "../src/messaging/chat.ts";
import { fanOut } from "../src/messaging/wake.ts";
import { getProjectDb, type InProject } from "../src/projects.ts";
import { accept, fedTeam, invite } from "./fed-support.ts";
import { testServer } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";
import { connect, next, subscribe, type Ws } from "./ws.ts";

const OWNER = "01J0WNER000000000000000000";
const OG = "01JGR0VP000000000000000000";
const LINK = "01JL1NK0000000000000000000";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A link from the owner that shares its group `name` with this project. */
function linkIn(t: Team, name: string): string {
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const link: Link = {
    id: LINK,
    peer_project_id: OWNER,
    peer_name: "acme",
    peer_url: "https://acme.example",
    peer_keys: "[]",
    share_out: "[]",
    share_in: `[{"id":"${OG}","name":"${name}","history":"all"}]`,
    allow_dm: false,
    state: "active",
    created_by: null,
    created_at: 5,
    revoked_at: null,
    peer_link_id: "01JB1NK0000000000000000000",
    alias: "acme",
  };
  insertLink(db, link);
  const g = groupByName(db, `acme-${name}`);
  if (g === null) throw new Error("no replica");
  return g.id;
}

/** The next frame of type `ty` on `ws` within about `ms`, or null. */
async function frameOf(ws: Ws, ty: string, ms: number): Promise<Json | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const f = await next(ws, Math.max(end - Date.now(), 1));
    if (f === null) return null;
    if (f.type === ty) return f;
  }
  return null;
}

test("foreign principals get nothing by accident", async () => {
  const t = await team();
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const foreign = (id: string, kind: string) => ({
    id,
    name: `far-${id.toLowerCase()}`,
    kind,
    account_id: null,
    role: null,
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  });
  const rem = ulid();
  const peer = ulid();
  insertForeignPrincipal(db, foreign(rem, "remote") as never, ["01JPEER0000000000000000000", "B7"]);
  insertForeignPrincipal(db, foreign(peer, "a2a") as never, null);
  // #all and the :agents selector reach members only.
  for (const body of [
    { chat: "#all", body: "hello everyone" },
    { chat: "#all", body: "agents, look", notify: "#all:agents" },
  ]) {
    const id = String(((await t.sent(t.alex, body)).message as Json).id);
    for (const p of [rem, peer])
      expect([body.body, p, delivery(db, id, p)]).toEqual([body.body, p, null]);
  }
  // Never addressed by name: a mention or a DM of their names is unknown.
  for (const name of [`far-${rem.toLowerCase()}`, `far-${peer.toLowerCase()}`]) {
    expect((await t.send(t.alex, { chat: `dm:@${name}`, body: "hi" })).status).toBe(404);
    const r = await t.send(t.alex, { chat: "#ops", body: `@${name} look` });
    if (r.status < 300) {
      const id = String(((await r.json()) as { message: Json }).message.id);
      for (const p of [rem, peer]) expect(delivery(db, id, p)).toBeNull();
    }
  }
  // Not listed as members; never seated in a group.
  const text = JSON.stringify(await ok(t.get(t.alex, "/v1/projects/shop/members")));
  expect(text.includes(rem) || text.includes(peer)).toBe(false);
  for (const id of [rem, peer]) {
    const r = await call(t.srv, "PUT", `/v1/projects/shop/groups/ops/members/${id}`, t.alex, {
      role: "member",
    });
    expect([404, 403]).toContain(r.status);
  }
  const ops = groupByName(db, "ops")?.id ?? "";
  const seated = groupMembers(db, ops).map((m) => m.principal_id);
  expect(seated.includes(rem) || seated.includes(peer)).toBe(false);
  // Member operations by id don't reach them either: not found, nothing changed.
  for (const id of [rem, peer]) {
    const path = `/v1/projects/shop/members/${id}`;
    expect((await call(t.srv, "PATCH", path, t.alex, { role: "admin" })).status).toBe(404);
    expect((await call(t.srv, "DELETE", path, t.alex)).status).toBe(404);
  }
  const r = principal(db, rem);
  expect([r?.kind, r?.role, r?.removed_at]).toEqual(["remote", null, null]);
  expect(principal(db, peer)?.removed_at).toBeNull();
});

/** shop shares #ops with home: its directory is logged. alex of shop, in shop. */
async function shared(): Promise<[Team, Team, InProject]> {
  const a = await fedTeam();
  const b = await fedTeam("home");
  await ok(accept(b, { code: await invite(a, a.alex, { share: ["#ops"] }) }));
  const db = getProjectDb(a.srv.state.projects, a.pid);
  const project = projectById(a.srv.db, a.pid);
  const me = principalByName(db, "alex");
  if (project === null || me === null) throw new Error("fixture");
  return [a, b, { project, db, me, session_id: null, scope: null }];
}

const roles = (t: Team, who: string, role: string) =>
  ok(call(t.srv, "PATCH", `/v1/projects/shop/members/${who}`, t.alex, { roles: [role] }));

test("the audience is read after the revision", async () => {
  const [a, b, ip] = await shared();
  const bob = principalByName(ip.db, "bob")?.id;
  // #ops resolved while bob is %developer, then bob becomes %reviewer, before the fan-out.
  const stale = groupChat(ip, "#ops");
  await roles(a, "bob", "reviewer");
  const fan = fanOut(ip, stale, "%developer please look", {
    notify: null,
    all: false,
    reply_to_sender: null,
    linked_dm: null,
  });
  expect(fan.recipients.some((r) => r.principal_id === bob && r.attention === "wake")).toBe(false);
  a.srv.stop();
  b.srv.stop();
});

test("a change and its undo still refuse an older resolution", async () => {
  const [a, b, ip] = await shared();
  const ops = groupByName(ip.db, "ops")?.id ?? "";
  const at = a.srv.clock.nowMs();
  const rev = directoryRev(ip.db, ops, at);
  await roles(a, "bob", "reviewer");
  await roles(a, "bob", "developer");
  const id = ulid();
  const m: NewMessage = {
    id,
    thread_id: id,
    chat_kind: "group",
    chat_id: ops,
    reply_to: null,
    sender_id: ip.me.id,
    kind: "text",
    body: "late",
    selectors: "{}",
    refs: null,
    hops: 0,
    priority: "normal",
    deliver_by: null,
    created_at: at,
    session_id: null,
    attachments: [],
    expires_at: null,
    collect_until: null,
    remote_targets: [],
    directory: rev,
    authority: null,
  };
  let changed = false;
  try {
    sendMessageOnce(
      ip.db,
      m,
      [],
      [],
      { fanout: 100, inbox_wake: 100, urgent_reserve: 10, sender_rate: null },
      null,
      () => "",
    );
  } catch (e) {
    changed = isKind(e, "directory_changed");
  }
  expect(changed).toBe(true);
  a.srv.stop();
  b.srv.stop();
});

/** The owner's directory at `gseq` naming `who`. */
function directory(gseq: number, who: string): Incoming {
  const body = canonicalJson({
    kind: "directory.changed",
    group_id: OG,
    members: [
      { principal: { project_id: OWNER, principal_id: "S1" }, kind: "human", name: who, roles: [] },
    ],
  });
  return {
    gseq,
    event_id: `D${gseq}`,
    kind: "directory.changed",
    message_id: null,
    original_digest: sha(body),
    body,
    sender: null,
    message_created_at: null,
    redaction_reason: null,
    proposal: null,
  };
}

async function service(t: Team, name: string, scope: string): Promise<string> {
  await ok(call(t.srv, "POST", "/v1/projects/shop/agents", t.bob, { name, kind: "service" }));
  const v = await ok(
    call(t.srv, "POST", `/v1/projects/shop/agents/${name}/service-tokens`, t.bob, {
      scope: [scope],
    }),
  );
  return String(v.token);
}

test("a directory frame follows the read boundary", async () => {
  const t = await team();
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const local = linkIn(t, "sec");
  const id = (n: string) => principalByName(db, n)?.id ?? "";
  putGroupMember(db, local, id("bob"), "member", id("alex"), 6);
  // Two services of bob, both seated: one may read #acme-sec, one #ops only.
  const reader = await service(t, "reader", "read:#acme-sec");
  const other = await service(t, "other", "read:#ops");
  for (const s of ["reader", "other"]) putGroupMember(db, local, id(s), "member", id("alex"), 7);
  const wsReader = await connect(t.srv, reader);
  const wsOther = await connect(t.srv, other);
  for (const ws of [wsReader, wsOther]) await subscribe(ws, ["project:shop"]);
  const g = { owner: OWNER, gid: OG };
  applyPage(db, LINK, g, 1, [directory(1, "s1")], 20);
  await t.sent(t.alex, { chat: "#ops", body: "tick" }); // wakes the streams
  expect(await frameOf(wsReader, "group.directory", 3000)).not.toBeNull();
  expect(await frameOf(wsOther, "group.directory", 300)).toBeNull();
  // bob (their owner) leaves the group: his services see no more of it.
  removeGroupMember(db, local, id("bob"), id("alex"), 30);
  applyPage(db, LINK, g, 1, [directory(2, "s2")], 40);
  await t.sent(t.alex, { chat: "#ops", body: "tick" });
  expect(await frameOf(wsReader, "group.directory", 300)).toBeNull();
  wsReader.socket.close();
  wsOther.socket.close();
});

/** The owner's creation of `id` at `gseq`, waking `bob` here. */
function created(gseq: number, id: string, me: string, bob: string): Incoming {
  const body = canonicalJson({
    kind: "message.created",
    message: {
      id,
      thread_id: id,
      reply_to: null,
      sender: { project_id: OWNER, principal_id: "S1" },
      sender_kind: "human",
      kind: "text",
      body: `work ${gseq}`,
      priority: "normal",
      hops: 0,
      selectors: {},
      refs: null,
      created_at: 10,
      expires_at: null,
    },
    mentions: [],
    files: [],
    targets: [
      { principal: { project_id: me, principal_id: bob }, attention: "wake", reason: "mentioned" },
    ],
  });
  return {
    gseq,
    event_id: `E${gseq}`,
    kind: "message.created",
    message_id: id,
    original_digest: sha(body),
    body,
    sender: null,
    message_created_at: null,
    redaction_reason: null,
    proposal: null,
  };
}

test("a promoted wake is a notice on a connected inbox", async () => {
  const srv = testServer();
  srv.state.msgLimits = { ...srv.state.msgLimits, inboxWake: 1, inboxUrgentReserve: 0 };
  const t = await team(srv);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const local = linkIn(t, "ops");
  const bob = principalByName(db, "bob")?.id ?? "";
  const alex = principalByName(db, "alex")?.id ?? "";
  putGroupMember(db, local, bob, "member", alex, 6);
  // Two wakes for bob; his inbox holds one: the second is held.
  const [m1, m2] = ["01JMSG0000000000000000000A", "01JMSG0000000000000000000B"];
  const page = [created(1, m1, t.pid, bob), created(2, m2, t.pid, bob)];
  applyPageLimited(db, LINK, { owner: OWNER, gid: OG }, 1, page, 20, {
    inbox_wake: 1,
    urgent_reserve: 0,
  });
  expect(delivery(db, m2, bob)?.attention).toBe("passive");
  // bob's inbox stream is connected (after M2 arrived, passive) ...
  const ws = await connect(t.srv, t.bob);
  await subscribe(ws, ["inbox"]);
  // ... and he handles M1: M2 becomes work (the federation pass promotes it), and the stream says so.
  await ok(call(t.srv, "POST", `/v1/projects/shop/deliveries/${m1}/ack`, t.bob));
  await fedPass(t.srv.state);
  const n = await frameOf(ws, "notice", 5000);
  expect((n?.data as Json)?.message_id).toBe(m2);
  expect(delivery(db, m2, bob)?.attention).toBe("wake");
  ws.socket.close();
});
