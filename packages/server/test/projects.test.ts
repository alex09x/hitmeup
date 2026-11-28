/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Projects and members over HTTP with bearer tokens (hitmeup-server
// tests/projects.rs; its groups test is in groups.test.ts).

import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { expectError, type TestServer, testServer } from "./support.ts";

type Json = Record<string, unknown> & { items?: Record<string, unknown>[] };

/** `method path` as `token`, with a JSON body when given. */
export function call(srv: TestServer, method: string, path: string, token: string, body?: unknown) {
  const headers: Record<string, string> = { "Hmu-Version": "1", authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return srv.send(path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The body of a successful answer. */
export async function ok(r: Promise<Response>): Promise<Json> {
  const res = await r;
  const text = await res.text();
  if (res.status < 200 || res.status > 299) throw new Error(`${res.status}: ${text}`);
  return text === "" ? {} : (JSON.parse(text) as Json);
}

/** A token on a new account `name`, and the account id. */
export function login(srv: TestServer, name: string): [string, string] {
  const a = srv.createAccount(name);
  return [srv.cliToken(a.id), a.id];
}

/** alex (owner of "shop") and bob (a member, via the fixture). */
export async function shop(
  srv: TestServer,
): Promise<{ alex: string; bob: string; pid: string; bobPid: string }> {
  const [alex] = login(srv, "alex");
  const [bob, bobAcc] = login(srv, "bob");
  const p = await ok(
    call(srv, "POST", "/v1/projects", alex, { name: "shop", display_name: "Shop" }),
  );
  const pid = String(p.id);
  const account = accountById(srv.db, bobAcc);
  if (account === null) throw new Error("no account");
  return { alex, bob, pid, bobPid: srv.addProjectMember(pid, account, "member") };
}

test("create, list, get and privacy", async () => {
  const srv = testServer();
  const [alex] = login(srv, "alex");
  const [eve] = login(srv, "eve");
  const p = await ok(call(srv, "POST", "/v1/projects", alex, { name: "Shop" }));
  expect([p.name, p.display_name, p.role]).toEqual(["shop", "shop", "owner"]);
  await expectError(
    await call(srv, "POST", "/v1/projects", eve, { name: "SHOP" }),
    409,
    "name.taken",
  );
  await expectError(
    await call(srv, "POST", "/v1/projects", eve, { name: "no spaces" }),
    400,
    "request.invalid",
  );
  // The failed create left no project directory behind.
  expect(readdirSync(join(srv.state.config.data_dir, "projects")).length).toBe(1);
  await ok(call(srv, "POST", "/v1/projects", alex, { name: "infra", display_name: "Infra" }));
  const v = await ok(call(srv, "GET", "/v1/projects", alex));
  expect(v.items?.map((x) => x.name)).toEqual(["infra", "shop"]);
  const me = await ok(call(srv, "GET", "/v1/me", alex));
  expect((me.projects as unknown[]).length).toBe(2);
  const byName = await ok(call(srv, "GET", "/v1/projects/SHOP", alex));
  const byId = await ok(call(srv, "GET", `/v1/projects/${p.id}`, alex));
  expect(byName.id).toBe(byId.id);
  // A non-member can't tell a project exists.
  for (const path of ["/v1/projects/shop", "/v1/projects/shop/members", "/v1/projects/nope"]) {
    await expectError(await call(srv, "GET", path, eve), 404, "address.not_found");
  }
  expect((await ok(call(srv, "GET", "/v1/projects", eve))).items).toEqual([]);
});

test("a repeated create with its key makes one project", async () => {
  const srv = testServer();
  const [alex] = login(srv, "alex");
  const send = (name: string) =>
    srv.send("/v1/projects", {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        authorization: `Bearer ${alex}`,
        "content-type": "application/json",
        "idempotency-key": "k1",
      },
      body: JSON.stringify({ name }),
    });
  const first = await ok(send("shop"));
  expect(await ok(send("shop"))).toEqual(first);
  await expectError(await send("other"), 409, "idempotency.key_reused");
  expect((await ok(call(srv, "GET", "/v1/projects", alex))).items?.length).toBe(1);
});

test("member roles and the last owner", async () => {
  const srv = testServer();
  const { alex, bob, bobPid } = await shop(srv);
  const v = await ok(call(srv, "GET", "/v1/projects/shop/members", bob));
  expect(v.items?.map((m) => [m.name, m.role])).toEqual([
    ["alex", "owner"],
    ["bob", "member"],
  ]);
  const path = (who: string) => `/v1/projects/shop/members/${who}`;
  // A member can't change roles.
  await expectError(
    await call(srv, "PATCH", path("alex"), bob, { role: "member" }),
    403,
    "scope.forbidden",
  );
  // The only owner can't step down.
  await expectError(
    await call(srv, "PATCH", path("@alex"), alex, { role: "admin" }),
    409,
    "scope.last_owner",
  );
  // Functional roles by name, role by id.
  const named = await ok(
    call(srv, "PATCH", path("@shop%2Fbob"), alex, { roles: ["developer", "ci"] }),
  );
  expect(named.roles).toEqual(["ci", "developer"]);
  expect((await ok(call(srv, "PATCH", path(bobPid), alex, { role: "admin" }))).role).toBe("admin");
  // An admin can't grant owner.
  await expectError(
    await call(srv, "PATCH", path("alex"), bob, { role: "member" }),
    403,
    "scope.forbidden",
  );
  await expectError(
    await call(srv, "PATCH", path("bob"), alex, { role: "king" }),
    400,
    "request.invalid",
  );
  await expectError(
    await call(srv, "PATCH", path("@infra%2Fbob"), alex, { role: "member" }),
    404,
    "address.not_found",
  );
  // Two owners: now alex may step down.
  await ok(call(srv, "PATCH", path("bob"), alex, { role: "owner" }));
  await ok(call(srv, "PATCH", path("alex"), alex, { role: "admin" }));
});
