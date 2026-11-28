/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups (hitmeup-server tests/projects.rs, its groups test) and invites and
// removal (tests/membership.rs). The parts of membership.rs that send
// messages, read inboxes, stream or use agents come with those routes.

import { expect, test } from "bun:test";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { expectError, testServer } from "./support.ts";
import { call, login, ok, shop } from "./team.ts";

test("groups: create, membership and rights", async () => {
  const srv = testServer();
  const { alex, bob } = await shop(srv);
  const g = await ok(
    call(srv, "POST", "/v1/projects/shop/groups", alex, { name: "#ops", members: ["@bob"] }),
  );
  expect([g.name, g.history]).toEqual(["ops", "all"]);
  expect((g.members as Record<string, unknown>[]).map((m) => [m.name, m.role])).toEqual([
    ["alex", "admin"],
    ["bob", "member"],
  ]);
  const groups = "/v1/projects/shop/groups";
  await expectError(await call(srv, "POST", groups, bob, { name: "OPS" }), 409, "name.taken");
  await expectError(
    await call(srv, "POST", groups, bob, { name: "x", members: ["@nobody"] }),
    404,
    "address.not_found",
  );
  await expectError(
    await call(srv, "POST", groups, bob, { name: "x", history: "some" }),
    400,
    "request.invalid",
  );
  await expectError(await call(srv, "POST", groups, bob, { name: "all" }), 409, "name.taken");
  // bob (a plain member) can't manage #ops, but can leave it.
  await expectError(
    await call(srv, "PUT", `${groups}/ops/members/alex`, bob, { role: "reader" }),
    403,
    "scope.forbidden",
  );
  expect((await call(srv, "DELETE", `${groups}/%23ops/members/bob`, bob)).status).toBe(204);
  await expectError(
    await call(srv, "DELETE", `${groups}/ops/members/bob`, bob),
    404,
    "address.not_found",
  );
  // The group admin adds bob back as a reader.
  const back = await ok(call(srv, "PUT", `${groups}/ops/members/@bob`, alex, { role: "reader" }));
  expect((back.members as Record<string, unknown>[])[1]?.role).toBe("reader");
  await expectError(
    await call(srv, "PUT", `${groups}/ops/members/bob`, alex, { role: "boss" }),
    400,
    "request.invalid",
  );
  // bob creates his own group and is its admin.
  await ok(call(srv, "POST", groups, bob, { name: "review", pins: "admins" }));
  const v = await ok(call(srv, "GET", groups, bob));
  // The built-in #all comes first.
  expect(v.items?.map((x) => x.name)).toEqual(["all", "ops", "review"]);
  await expectError(await call(srv, "GET", `${groups}/nope`, bob), 404, "address.not_found");
  const all = await ok(call(srv, "GET", `${groups}/%23all`, bob));
  expect([all.builtin, all.pins]).toEqual([true, "admins"]);
});

const invite = (srv: ReturnType<typeof testServer>, who: string, role: string) =>
  call(srv, "POST", "/v1/projects/shop/invites", who, { role });
const accept = (srv: ReturnType<typeof testServer>, who: string, token: string) =>
  call(srv, "POST", `/v1/invites/${token}/accept`, who);
const remove = (srv: ReturnType<typeof testServer>, who: string, member: string) =>
  call(srv, "DELETE", `/v1/projects/shop/members/${member}`, who);

test("an invite adds one account once", async () => {
  const srv = testServer();
  const { alex, pid } = await shop(srv);
  const v = await ok(invite(srv, alex, "member"));
  const tok = String(v.token);
  expect(tok.startsWith(`hmu_i_${pid}_`)).toBe(true);
  expect(String(v.url).endsWith(tok)).toBe(true);
  const [erin] = login(srv, "erin");
  const j = await ok(accept(srv, erin, tok));
  expect([
    (j.project as Record<string, unknown>).name,
    (j.principal as Record<string, unknown>).role,
  ]).toEqual(["shop", "member"]);
  expect((await ok(call(srv, "GET", "/v1/projects", erin))).items?.map((p) => p.name)).toEqual([
    "shop",
  ]);
  const [fay] = login(srv, "fay");
  await expectError(await accept(srv, fay, tok), 410, "invite.used");
  const again = String((await ok(invite(srv, alex, "member"))).token);
  await expectError(await accept(srv, erin, again), 400, "request.invalid");
  await ok(accept(srv, fay, again));
  // Expired, and garbage.
  const late = String((await ok(invite(srv, alex, "member"))).token);
  srv.clock.advance(7 * 24 * 60 * 60 * 1000);
  const [gus] = login(srv, "gus");
  await expectError(await accept(srv, gus, late), 410, "invite.expired");
  await expectError(await accept(srv, gus, "hmu_i_nope"), 410, "invite.expired");
});

test("an invite grants no more than the inviter's role", async () => {
  const srv = testServer();
  const { alex, bob } = await shop(srv);
  await expectError(await invite(srv, bob, "admin"), 403, "scope.forbidden");
  await expectError(await invite(srv, bob, "boss"), 400, "request.invalid");
  await ok(invite(srv, bob, "member"));
  const tok = String((await ok(invite(srv, alex, "admin"))).token);
  const [erin] = login(srv, "erin");
  expect(((await ok(accept(srv, erin, tok))).principal as Record<string, unknown>).role).toBe(
    "admin",
  );
});

test("who may remove whom, and coming back keeps the id", async () => {
  const srv = testServer();
  const { alex, bob, pid } = await shop(srv);
  const [carol, carolAcc] = login(srv, "carol");
  const [, daveAcc] = login(srv, "dave");
  const account = (id: string) => {
    const a = accountById(srv.db, id);
    if (a === null) throw new Error("no account");
    return a;
  };
  srv.addProjectMember(pid, account(carolAcc), "member");
  srv.addProjectMember(pid, account(daveAcc), "member");
  await expectError(await remove(srv, carol, "dave"), 403, "scope.forbidden");
  await ok(call(srv, "PATCH", "/v1/projects/shop/members/carol", alex, { role: "admin" }));
  await expectError(await remove(srv, carol, "alex"), 403, "scope.forbidden");
  await expectError(await remove(srv, alex, "alex"), 409, "scope.last_owner");
  expect((await remove(srv, carol, "bob")).status).toBe(204);
  await expectError(await remove(srv, carol, "bob"), 404, "address.not_found");
  await expectError(await call(srv, "GET", "/v1/projects/shop", bob), 404, "address.not_found");
  expect((await ok(call(srv, "GET", "/v1/projects", bob))).items).toEqual([]);
  // Coming back: principal ids are for life.
  const members = await ok(call(srv, "GET", "/v1/projects/shop/members", alex));
  const before = members.items?.find((m) => m.name === "dave")?.id;
  const [dave] = [srv.cliToken(daveAcc)];
  expect((await remove(srv, alex, "dave")).status).toBe(204);
  const tok = String((await ok(invite(srv, alex, "member"))).token);
  const backAgain = await ok(accept(srv, dave, tok));
  expect((backAgain.principal as Record<string, unknown>).id).toBe(before);
});
