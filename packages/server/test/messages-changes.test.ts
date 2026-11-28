/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Changing sent messages (hitmeup-server tests/messages_changes.rs and
// tests/change_rights.rs): the people's part. The agent and service parts
// come with agent sign-in, the stream parts with the stream.

import { expect, test } from "bun:test";
import { BODY_CHARS } from "@hitmeup/proto";
import { revisionCount } from "@hitmeup/store/src/project/edits.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { getProjectDb } from "../src/projects.ts";
import { expectError } from "./support.ts";
import { call, type Json, login, ok, type Team, team } from "./team.ts";

const path = (id: unknown) => `/v1/projects/shop/messages/${String(id)}`;

const sendOps = async (t: Team, who: string, body: string) =>
  (await t.sent(who, { chat: "#ops", body })).message as Json;

/** `method path` as `token` with an Idempotency-Key. */
const keyed = (t: Team, method: string, p: string, token: string, key: string, body?: unknown) =>
  t.srv.send(p, {
    method,
    headers: {
      "Hmu-Version": "1",
      "Idempotency-Key": key,
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

test("only the sender edits, and nobody is woken again", async () => {
  const t = await team();
  const m = await sendOps(t, t.alex, "deploy at 5 %developer");
  expect((await t.inbox(t.bob, "?attention=wake")).length).toBe(1);
  const v = await ok(call(t.srv, "PATCH", path(m.id), t.alex, { body: "deploy at 6 %developer" }));
  expect(v.body).toBe("deploy at 6 %developer");
  expect(typeof v.edited_at).toBe("string");
  // An edit never wakes again.
  expect((await t.inbox(t.bob, "?attention=wake")).length).toBe(1);
  await expectError(
    await call(t.srv, "PATCH", path(m.id), t.bob, { body: "mine" }),
    403,
    "scope.forbidden",
  );
  await expectError(
    await call(t.srv, "PATCH", path(m.id), t.alex, { body: "  " }),
    400,
    "request.invalid",
  );
  await expectError(
    await call(t.srv, "PATCH", path(m.id), t.alex, { body: "x".repeat(BODY_CHARS + 1) }),
    413,
    "limits.body_too_long",
  );
  await expectError(
    await call(t.srv, "PATCH", path(m.id), t.dave, { body: "x" }),
    404,
    "address.not_found",
  );
});

test("deletion leaves a tombstone and frees the inbox", async () => {
  const t = await team();
  const m = await sendOps(t, t.bob, "oops, secret %developer");
  await expectError(await call(t.srv, "DELETE", path(m.id), t.carol), 403, "scope.forbidden");
  expect((await call(t.srv, "DELETE", path(m.id), t.bob)).status).toBe(204);
  const v = await ok(t.get(t.carol, path(m.id)));
  expect(v.body).toBeNull();
  expect((v.deleted as Json).by).toBe((v.from as Json).id);
  await expectError(
    await call(t.srv, "PATCH", path(m.id), t.bob, { body: "x" }),
    410,
    "message.deleted",
  );
  await expectError(await call(t.srv, "DELETE", path(m.id), t.bob), 410, "message.deleted");
  // Group admins and project admins delete others' messages.
  const m2 = await sendOps(t, t.bob, "two");
  await t.join("ops", "carol", "admin");
  expect((await call(t.srv, "DELETE", path(m2.id), t.carol)).status).toBe(204);
  const m3 = await sendOps(t, t.carol, "three");
  expect((await call(t.srv, "DELETE", path(m3.id), t.alex)).status).toBe(204);
  const inbox = await t.inbox(t.bob, "");
  expect(inbox.every((d) => (d.message as Json).body !== "three")).toBe(true);
});

test("pins follow the group setting", async () => {
  const t = await team();
  const m = await sendOps(t, t.carol, "runbook: …");
  const pin = `${path(m.id)}/pin`;
  await ok(call(t.srv, "PUT", pin, t.bob));
  expect((await ok(t.get(t.carol, path(m.id)))).pinned).toBe(true);
  const pins = await ok(t.get(t.carol, "/v1/projects/shop/chats/%23ops/pins"));
  const first = pins.items?.[0] as Json;
  expect([(first.message as Json).id, (first.pinned_by as Json).name]).toEqual([m.id, "bob"]);
  await expectError(
    await t.get(t.dave, "/v1/projects/shop/chats/%23ops/pins"),
    404,
    "address.not_found",
  );
  await t.join("ops", "carol", "reader");
  await expectError(await call(t.srv, "DELETE", pin, t.carol), 403, "scope.forbidden");
  await ok(call(t.srv, "DELETE", pin, t.bob));
  expect((await ok(t.get(t.carol, "/v1/projects/shop/chats/%23ops/pins"))).items).toEqual([]);
  // pins: admins. A member can't; a group admin can.
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
      name: "sec",
      pins: "admins",
      members: ["@bob", "@carol"],
    }),
  );
  const s = (await t.sent(t.bob, { chat: "#sec", body: "pin me" })).message as Json;
  await expectError(await call(t.srv, "PUT", `${path(s.id)}/pin`, t.bob), 403, "scope.forbidden");
  await t.join("sec", "carol", "admin");
  await ok(call(t.srv, "PUT", `${path(s.id)}/pin`, t.carol));
  // #all: project admins; DMs: participants.
  const a = (await t.sent(t.bob, { chat: "#*", body: "all" })).message as Json;
  await expectError(await call(t.srv, "PUT", `${path(a.id)}/pin`, t.bob), 403, "scope.forbidden");
  await ok(call(t.srv, "PUT", `${path(a.id)}/pin`, t.alex));
  const d = (await t.sent(t.bob, { chat: "dm:@carol", body: "dm" })).message as Json;
  await ok(call(t.srv, "PUT", `${path(d.id)}/pin`, t.carol));
});

test("traces are for the sender and auditors", async () => {
  const t = await team();
  const m = await sendOps(t, t.alex, "status? %developer");
  const trace = `${path(m.id)}/trace`;
  const v = await ok(t.get(t.alex, trace));
  const items = v.items ?? [];
  expect(items.length).toBe(2);
  const bob = items.find((i) => (i.recipient as Json).name === "bob") as Json;
  expect([bob.attention, bob.state]).toEqual(["wake", "pending"]);
  await expectError(await t.get(t.bob, trace), 403, "scope.forbidden");
  // Auditors trace any message.
  const [erin, acc] = login(t.srv, "erin");
  const account = accountById(t.srv.db, acc);
  if (account === null) throw new Error("no erin");
  t.srv.addProjectMember(t.pid, account, "member", true);
  expect((await ok(t.get(erin, trace))).items?.length).toBe(2);
});

test("keyed edits and deletes replay, and deletion erases stored replies", async () => {
  const t = await team();
  const body = { chat: "#ops", body: "the secret plan" };
  const r = await keyed(t, "POST", "/v1/projects/shop/messages", t.alex, "send-1", body);
  const status = r.status;
  const first = (await r.json()) as Json;
  const id = (first.message as Json).id;
  // A keyed edit twice: one revision.
  const edit = { body: "the secret plan v2" };
  for (let i = 0; i < 2; i++) {
    const e = (await (await keyed(t, "PATCH", path(id), t.alex, "edit-1", edit)).json()) as Json;
    expect(e.body).toBe("the secret plan v2");
  }
  // The original and one edit.
  expect(revisionCount(getProjectDb(t.srv.state.projects, t.pid), String(id))).toBe(2);
  // A keyed delete twice: 204 both times.
  for (let i = 0; i < 2; i++)
    expect((await keyed(t, "DELETE", path(id), t.alex, "del-1")).status).toBe(204);
  // Replaying the send and the edit gives their identity back, never the text.
  const again = await keyed(t, "POST", "/v1/projects/shop/messages", t.alex, "send-1", body);
  expect(again.status).toBe(status);
  const replay = (await again.json()) as Json;
  const rm = replay.message as Json;
  expect(rm.id).toBe(id);
  expect(rm.body).toBeNull();
  expect(typeof rm.deleted).toBe("object");
  const edited = (await (await keyed(t, "PATCH", path(id), t.alex, "edit-1", edit)).json()) as Json;
  expect(JSON.stringify(edited)).not.toContain("secret plan");
  // The tombstone keeps the wire shape: the keys are there, redacted.
  for (const x of [rm, edited]) {
    expect("body" in x && x.body === null).toBe(true);
    expect(x.refs).toEqual([]);
    expect(x.pinned).toBe(false);
  }
  // Without a key, a second delete is 410.
  await expectError(await call(t.srv, "DELETE", path(id), t.alex), 410, "message.deleted");
});

test("deletion needs no read access, but the right to delete", async () => {
  const t = await team();
  // bob posts in #ops, then leaves it: still his message to delete.
  const own = await sendOps(t, t.bob, "mine");
  await t.leave("ops", "bob");
  await expectError(await t.get(t.bob, path(own.id)), 404, "address.not_found");
  expect((await call(t.srv, "DELETE", path(own.id), t.bob)).status).toBe(204);
  // A project admin (not an auditor) moderates a DM it can't read.
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/carol", t.alex, { role: "admin" }));
  const dm = (await t.sent(t.bob, { chat: "dm:@dave", body: "spam" })).message as Json;
  await expectError(await t.get(t.carol, path(dm.id)), 404, "address.not_found");
  // A reader without the right gets 403; a stranger can't tell it exists.
  await expectError(await call(t.srv, "DELETE", path(dm.id), t.dave), 403, "scope.forbidden");
  await ok(call(t.srv, "POST", "/v1/projects", t.dave, { name: "lab" }));
  await expectError(
    await call(t.srv, "DELETE", path(dm.id).replace("/shop/", "/lab/"), t.dave),
    404,
    "address.not_found",
  );
  expect((await call(t.srv, "DELETE", path(dm.id), t.carol)).status).toBe(204);
});
