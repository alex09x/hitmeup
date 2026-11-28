/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Changes and traces by agents and services (hitmeup-server
// tests/change_rights.rs and the agent part of tests/messages_changes.rs).

import { expect, test } from "bun:test";
import { agent, create, token } from "./agent.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const msg = (id: unknown) => `/v1/projects/shop/messages/${String(id)}`;
const id = (v: Json) => (v.message as Json).id;

async function serviceToken(t: Team, scope: unknown): Promise<string> {
  return String(
    (await ok(call(t.srv, "POST", "/v1/projects/shop/agents/ci/service-tokens", t.bob, { scope })))
      .token,
  );
}

const setRole = async (t: Team, who: string, role: string) => {
  await ok(call(t.srv, "PATCH", `/v1/projects/shop/members/${who}`, t.alex, { role }));
};

test("a read-only credential never changes a message", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await t.join("ops", "ci", "member");
  const writer = await serviceToken(t, ["post:#ops", "read:#ops"]);
  const m = id(await t.sent(writer, { chat: "#ops", body: "deploy 812" }));
  const reader = await serviceToken(t, ["read:#ops"]);
  await expectError(
    await call(t.srv, "PATCH", msg(m), reader, { body: "x" }),
    403,
    "scope.forbidden",
  );
  await expectError(await call(t.srv, "PUT", `${msg(m)}/pin`, reader), 403, "scope.forbidden");
  await expectError(await call(t.srv, "DELETE", msg(m), reader), 403, "scope.forbidden");
  // The same principal with a write grant may.
  await ok(call(t.srv, "PATCH", msg(m), writer, { body: "deploy 813" }));
  expect((await call(t.srv, "DELETE", msg(m), writer)).status).toBe(204);
});

test("the owner of a sending agent traces its messages", async () => {
  const t = await team();
  const tok = await token(t.srv, await agent(t, t.bob, "builder", 1));
  await t.join("ops", "builder", "member");
  const am = id(await t.sent(tok, { chat: "#ops", body: "built" }));
  await ok(t.get(t.bob, `${msg(am)}/trace`));
  await expectError(await t.get(t.carol, `${msg(am)}/trace`), 403, "scope.forbidden");
});

test("an owner traces their agent's DM without reading it", async () => {
  const t = await team();
  const tok = await token(t.srv, await agent(t, t.bob, "builder", 1));
  const m = id(await t.sent(tok, { chat: "dm:@dave", body: "private" }));
  const trace = `${msg(m)}/trace`;
  await expectError(await t.get(t.bob, msg(m)), 404, "address.not_found");
  const v = await ok(t.get(t.bob, trace));
  expect(((v.items?.[0] as Json).recipient as Json).name).toBe("dave");
  // A trace carries no text.
  expect(JSON.stringify(v)).not.toContain("private");
  await expectError(await t.get(t.carol, trace), 404, "address.not_found");
  await expectError(await t.get(t.dave, trace), 403, "scope.forbidden");
});

test("an agent moderates only while its owner may", async () => {
  const t = await team();
  // builder (owned by bob, a plain member) is made a project admin.
  const d = await agent(t, t.bob, "builder", 1);
  await setRole(t, "builder", "admin");
  const tok = await token(t.srv, d);
  const dm = id(await t.sent(t.carol, { chat: "dm:@dave", body: "between us" }));
  await expectError(await call(t.srv, "DELETE", msg(dm), tok), 404, "address.not_found");
  // A group admin agent whose owner only reads: no admin pins either.
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
      name: "rel",
      pins: "admins",
      members: ["@bob"],
    }),
  );
  await t.join("rel", "builder", "admin");
  await t.join("rel", "bob", "reader");
  const p = id(await t.sent(t.alex, { chat: "#rel", body: "v2 notes" }));
  const pin = `${msg(p)}/pin`;
  await expectError(await call(t.srv, "PUT", pin, tok), 403, "scope.forbidden");
  await expectError(await call(t.srv, "DELETE", msg(p), tok), 403, "scope.forbidden");
  // The owner becomes an admin: now it may; demoted again: no longer.
  await setRole(t, "bob", "admin");
  await ok(call(t.srv, "PUT", pin, tok));
  await setRole(t, "bob", "member");
  await expectError(await call(t.srv, "DELETE", msg(dm), tok), 404, "address.not_found");
  await expectError(await call(t.srv, "DELETE", pin, tok), 403, "scope.forbidden");
  // Its own message stays its own to delete (bob may post again).
  await t.join("rel", "bob", "member");
  const own = id(await t.sent(tok, { chat: "#rel", body: "mine" }));
  expect((await call(t.srv, "DELETE", msg(own), tok)).status).toBe(204);
});

test("a trace stays inside the credential's scope", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await t.join("ops", "ci", "member");
  const dmToken = await serviceToken(t, ["post:dm"]);
  const opsToken = await serviceToken(t, ["post:#ops", "read:#ops"]);
  const dm = id(await t.sent(dmToken, { chat: "dm:@dave", body: "build done" }));
  const trace = `${msg(dm)}/trace`;
  // Its own receipt with the token that sent it.
  await ok(t.get(dmToken, trace));
  await expectError(await t.get(opsToken, msg(dm)), 404, "address.not_found");
  await expectError(await t.get(opsToken, trace), 404, "address.not_found");
});
