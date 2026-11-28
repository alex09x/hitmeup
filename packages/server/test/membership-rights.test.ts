/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What removal ends and what an invite may bring back (hitmeup-server
// tests/membership_rights.rs; its sign-up ceremonies are in
// invite-signup.test.ts): audit rights, owned agents' work, issuers'
// invites, the membership index after a crash, idempotent removal, removing
// agents, and provisional sign-up joins.

import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import {
  acceptInvite,
  checkInvite,
  removeMember,
  reserveSignupJoin,
  undoSignupJoin,
} from "@hitmeup/store/src/project/membership.ts";
import {
  listPrincipals,
  principal,
  principalByAccount,
} from "@hitmeup/store/src/project/principals.ts";
import {
  accountById,
  accountByUsername,
  disableAccount,
} from "@hitmeup/store/src/server/accounts.ts";
import { membership } from "@hitmeup/store/src/server/projects.ts";
import { getProjectDb, projectPath } from "../src/projects.ts";
import { reconcileMemberships } from "../src/routes/membership.ts";
import { hash } from "../src/secret.ts";
import { agent, token as agentToken, create } from "./agent.ts";
import { expectError, tempDir, testServer } from "./support.ts";
import { call, type Json, login, ok, type Team, team } from "./team.ts";
import { closed, connect, recv, subscribe } from "./ws.ts";

const invite = async (t: Team, who: string, role: string) =>
  String((await ok(call(t.srv, "POST", "/v1/projects/shop/invites", who, { role }))).token);
const accept = (t: Team, who: string, tok: string) =>
  call(t.srv, "POST", `/v1/invites/${tok}/accept`, who);
const remove = (t: Team, who: string, member: string) =>
  call(t.srv, "DELETE", `/v1/projects/shop/members/${member}`, who);
const msg = (id: unknown) => `/v1/projects/shop/messages/${String(id)}`;
const db = (t: Team) => getProjectDb(t.srv.state.projects, t.pid);
const now = (t: Team) => t.srv.clock.nowMs();
const promote = (t: Team, who: string, role: string) =>
  ok(call(t.srv, "PATCH", `/v1/projects/shop/members/${who}`, t.alex, { role }));

test("an auditor who comes back as a member audits nothing", async () => {
  const t = await team();
  const [erin, acc] = login(t.srv, "erin");
  const account = accountById(t.srv.db, acc);
  if (account === null) throw new Error("erin's account");
  t.srv.addProjectMember(t.pid, account, "member", true);
  const dm = ((await t.sent(t.bob, { chat: "dm:@dave", body: "private" })).message as Json).id;
  await ok(t.get(erin, msg(dm)));
  expect((await remove(t, t.alex, "erin")).status).toBe(204);
  // A plain member invites erin back as a member.
  await ok(accept(t, erin, await invite(t, t.bob, "member")));
  await expectError(await t.get(erin, msg(dm)), 404, "address.not_found");
});

test("an owner removed and back finds their agent's old work retired", async () => {
  const t = await team();
  const d = await agent(t, t.bob, "builder", 1);
  await t.sent(t.alex, { chat: "dm:@builder", body: "build 812" });
  expect((await remove(t, t.alex, "bob")).status).toBe(204);
  await ok(accept(t, t.bob, await invite(t, t.alex, "member")));
  await ok(call(t.srv, "POST", "/v1/projects/shop/agents/builder/resume", t.bob));
  const tok = await agentToken(t.srv, d);
  const items = await t.inbox(tok, "?state=all");
  expect([items.length, items[0]?.retired]).toEqual([1, "access_revoked"]);
  expect((await t.inbox(tok, "")).every((x) => typeof x.retired === "string")).toBe(true);
  const id = (items[0]?.message as Json).id;
  const r = await call(t.srv, "POST", `/v1/projects/shop/deliveries/${id}/take`, tok);
  expect(r.ok).toBe(false);
});

test("invites follow their issuer's current rights", async () => {
  const t = await team();
  // carol's own invite doesn't bring her back after removal.
  const own = await invite(t, t.carol, "member");
  expect((await remove(t, t.alex, "carol")).status).toBe(204);
  await expectError(await accept(t, t.carol, own), 410, "invite.expired");
  // An admin's admin invite stops when the admin is demoted.
  await promote(t, "bob", "admin");
  const adminInvite = await invite(t, t.bob, "admin");
  const memberInvite = await invite(t, t.bob, "member");
  await promote(t, "bob", "member");
  const [erin] = login(t.srv, "erin");
  await expectError(await accept(t, erin, adminInvite), 410, "invite.expired");
  // A grant bob still has keeps working.
  expect(((await ok(accept(t, erin, memberInvite))).principal as Json).role).toBe("member");
});

test("a lost index write is repaired by a retry or a restart", async () => {
  const dir = tempDir();
  const t = await team(testServer(dir));
  const tok = await invite(t, t.alex, "member");
  const [erin, acc] = login(t.srv, "erin");
  // The project committed; the server crashed before the index write.
  acceptInvite(db(t), hash(tok), acc, "erin", now(t));
  await expectError(await t.get(erin, "/v1/projects/shop/groups"), 404, "address.not_found");
  // Retrying the same invite with the same account repairs it.
  expect(((await ok(accept(t, erin, tok))).principal as Json).name).toBe("erin");
  await ok(t.get(erin, "/v1/projects/shop/groups"));
  // Another one is left broken, and the server restarts.
  const tok2 = await invite(t, t.alex, "member");
  const [fay, acc2] = login(t.srv, "fay");
  acceptInvite(db(t), hash(tok2), acc2, "fay", now(t));
  // A sign-up joined (provisionally), then crashed before its account was made.
  const tok3 = await invite(t, t.alex, "member");
  const ghost = reserveSignupJoin(db(t), hash(tok3), "NO-SUCH-ACCOUNT", "ghost", now(t));
  // And another project's file is unreadable.
  const lab = String((await ok(call(t.srv, "POST", "/v1/projects", t.alex, { name: "lab" }))).id);
  const labFile = projectPath(t.srv.state.projects, lab);
  t.srv.stop();
  writeFileSync(labFile, "not a database");
  const srv = testServer(dir, t.srv.clock);
  // What the server does before it serves.
  const repair = reconcileMemberships(srv.db, srv.state.projects, srv.clock.nowMs());
  expect(repair.failed.length).toBe(1);
  // Repaired despite the bad project.
  expect((await call(srv, "GET", "/v1/projects/shop/groups", fay)).status).toBe(200);
  const pdb = getProjectDb(srv.state.projects, t.pid);
  expect(principal(pdb, ghost.id)).toBeNull();
  // Its invite is free again.
  expect(checkInvite(pdb, hash(tok3), srv.clock.nowMs())).toBe("member");
  srv.stop();
});

test("a keyed removal replays and removing an agent ends its credentials", async () => {
  const t = await team();
  const keyed = () =>
    t.srv.send("/v1/projects/shop/members/dave", {
      method: "DELETE",
      headers: { "Hmu-Version": "1", "Idempotency-Key": "rm-1", authorization: `Bearer ${t.alex}` },
    });
  expect((await keyed()).status).toBe(204);
  expect((await keyed()).status).toBe(204);
  // An agent and a service of bob's, with live credentials and a stream.
  const d = await agent(t, t.bob, "builder", 1);
  await t.join("ops", "builder", "member");
  const tok = await agentToken(t.srv, d);
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  const svc = String(
    (
      await ok(
        call(t.srv, "POST", "/v1/projects/shop/agents/ci/service-tokens", t.bob, {
          scope: ["post:dm"],
        }),
      )
    ).token,
  );
  const m = ((await t.sent(t.alex, { chat: "#ops", body: "@builder build" })).message as Json).id;
  const ws = await connect(t.srv, tok);
  await subscribe(ws, ["inbox"]);
  for (const who of ["builder", "ci"]) expect((await remove(t, t.alex, who)).status).toBe(204);
  expect(((await recv(ws)).error as Json).code).toBe("auth.invalid");
  await closed(ws);
  for (const token of [tok, svc]) {
    await expectError(await t.send(token, { chat: "dm:@carol", body: "x" }), 401, "auth.invalid");
  }
  const g = await ok(t.get(t.alex, "/v1/projects/shop/groups/ops"));
  expect((g.members as Json[]).some((x) => x.name === "builder")).toBe(false);
  const tr = await ok(t.get(t.alex, `${msg(m)}/trace`));
  const row = (tr.items as Json[]).find((r) => (r.recipient as Json).name === "builder");
  expect(row?.retired).toBe("access_revoked");
  // The last owner stays.
  await expectError(await remove(t, t.alex, "alex"), 409, "scope.last_owner");
});

test("the invite link opens a join page", async () => {
  const t = await team();
  const tok = await invite(t, t.alex, "member");
  const r = await t.srv.send(`/invite/${tok}`);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-security-policy") ?? "").toContain("default-src");
  const html = await r.text();
  expect(html).toContain('data-page="invite"');
  expect(html).toContain(`data-token="${tok}"`);
  // The page's script knows the invite flow.
  const js = await (await t.srv.send("/assets/auth.js")).text();
  for (const part of ["invite()", "/passkey/finish", "/accept"]) expect(js).toContain(part);
});

test("a provisional join is nobody until its account exists", async () => {
  const t = await team();
  const tok = await invite(t, t.alex, "member");
  const zed = reserveSignupJoin(db(t), hash(tok), "ACC-ZED", "zed", now(t));
  // Traffic in the gap never reaches it, and no seat can be given to it.
  const all = ((await t.sent(t.alex, { chat: "#*", body: "hello all" })).message as Json).id;
  expect(JSON.stringify(await ok(t.get(t.alex, `${msg(all)}/trace`)))).not.toContain('"zed"');
  const r = await call(t.srv, "PUT", "/v1/projects/shop/groups/ops/members/zed", t.alex, {
    role: "member",
  });
  expect(r.status >= 400 && r.status < 500).toBe(true);
  expect(JSON.stringify(await ok(t.get(t.alex, "/v1/projects/shop/members")))).not.toContain(
    '"zed"',
  );
  // The account fails: the undo leaves nothing behind.
  expect(undoSignupJoin(db(t), zed.id, now(t))).toBe(true);
  expect(principal(db(t), zed.id)).toBeNull();
  expect(checkInvite(db(t), hash(tok), now(t))).toBe("member");
});

test("a disabled issuer's invites stop working", async () => {
  const t = await team();
  await promote(t, "carol", "admin");
  const tok = await invite(t, t.carol, "member");
  // carol's account is disabled server-wide; her project seat stays.
  const carol = accountByUsername(t.srv.db, "carol");
  if (carol === null) throw new Error("carol's account");
  disableAccount(t.srv.db, carol.id, now(t));
  const [erin] = login(t.srv, "erin");
  await expectError(await accept(t, erin, tok), 410, "invite.expired");
  const r = await t.srv.send(`/v1/invites/${tok}/passkey/begin`, {
    method: "POST",
    headers: { "Hmu-Version": "1", "content-type": "application/json" },
    body: JSON.stringify({ username: "fay" }),
  });
  await expectError(r, 410, "invite.expired");
});

test("a signup whose account committed is finished after a crash", async () => {
  const dir = tempDir();
  const t = await team(testServer(dir));
  const tok = await invite(t, t.alex, "member");
  const tok2 = await invite(t, t.alex, "member");
  // The account was made, then the process died before the join finished.
  const kim = t.srv.createAccount("kim");
  const p = reserveSignupJoin(db(t), hash(tok), kim.id, "kim", now(t));
  // And a former invitee was removed on purpose: it must stay removed.
  const lou = t.srv.createAccount("lou");
  acceptInvite(db(t), hash(tok2), lou.id, "lou", now(t));
  const alex = listPrincipals(db(t)).find((x) => x.name === "alex")?.id ?? "";
  const louP = principalByAccount(db(t), lou.id)?.id ?? "";
  removeMember(db(t), alex, louP, now(t));
  t.srv.stop();
  const srv = testServer(dir, t.srv.clock);
  reconcileMemberships(srv.db, srv.state.projects, srv.clock.nowMs());
  const pdb = getProjectDb(srv.state.projects, t.pid);
  // Finished: a member now, and indexed.
  expect(principal(pdb, p.id)?.removed_at).toBeNull();
  expect(membership(srv.db, kim.id, t.pid)).not.toBeNull();
  expect(principal(pdb, louP)?.removed_at).not.toBeNull();
  srv.stop();
});

test("a retry of the same invite finishes its own provisional join", async () => {
  const t = await team();
  const tok = await invite(t, t.alex, "member");
  const [kim, acc] = login(t.srv, "kim");
  reserveSignupJoin(db(t), hash(tok), acc, "kim", now(t));
  // Not yet a member; accepting the same invite finishes it.
  expect(((await ok(accept(t, kim, tok))).principal as Json).name).toBe("kim");
  await ok(t.get(kim, "/v1/projects/shop/groups"));
});
