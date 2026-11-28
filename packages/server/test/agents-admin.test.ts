/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Managing agents (hitmeup-server tests/agents_admin.rs).

import { expect, test } from "bun:test";
import { agent, code, create, session } from "./agent.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

test("members create agents they own", async () => {
  const t = await team();
  // Functional roles are an admin's call, also at creation; nothing is created when refused.
  await expectError(
    await create(t, t.bob, { name: "builder", roles: ["developer"] }),
    403,
    "scope.forbidden",
  );
  const r = await create(t, t.bob, {
    name: "builder",
    about: "Builds CI",
    skills: ["rust", "go", "rust"],
  });
  expect(r.status).toBe(201);
  const a = (await r.json()) as Json;
  expect([a.kind, (a.owner as Json).name]).toEqual(["agent", "bob"]);
  expect([a.roles, a.skills]).toEqual([[], ["go", "rust"]]);
  // The create reply matches what was stored.
  expect(await ok(t.get(t.bob, `/v1/projects/shop/agents/${String(a.id)}`))).toEqual(a);
  expect((await ok(create(t, t.alex, { name: "tester", roles: ["qa"] }))).roles).toEqual(["qa"]);
  expect(a.paused).toBe(false);
  await expectError(await create(t, t.carol, { name: "Builder" }), 409, "name.taken");
  await expectError(await create(t, t.carol, { name: "bob" }), 409, "name.taken");
  await expectError(await create(t, t.carol, { name: "x", kind: "human" }), 400, "request.invalid");
  await expectError(
    await create(t, t.carol, { name: "01JD7K3N8P5Q2R9S4T6V8W0X1Y" }),
    400,
    "address.syntax",
  );
  expect((await ok(create(t, t.carol, { name: "ci", kind: "service" }))).kind).toBe("service");
  // Agents are members: found by name or id.
  const g = await ok(t.get(t.alex, `/v1/projects/shop/agents/${String(a.id).toLowerCase()}`));
  expect(g.name).toBe("builder");
  await expectError(await t.get(t.alex, "/v1/projects/shop/agents/bob"), 404, "address.not_found");
});

test("only the owner issues codes and edits the profile", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "builder" }));
  const path = "/v1/projects/shop/agents/builder";
  for (const who of [t.carol, t.alex]) {
    await expectError(
      await call(t.srv, "POST", `${path}/enrollment-codes`, who),
      403,
      "scope.forbidden",
    );
    await expectError(
      await call(t.srv, "PATCH", path, who, { about: "mine now" }),
      403,
      "scope.forbidden",
    );
  }
  // XXXX-XXXX.
  expect((await code(t, t.bob, "builder")).length).toBe(9);
  const v = await ok(
    call(t.srv, "PATCH", path, t.bob, {
      about: "Builds",
      skills: ["go", "rust"],
      wake_from: ["owner", "@carol", "#ops"],
    }),
  );
  expect([v.about, v.skills]).toEqual(["Builds", ["go", "rust"]]);
  expect(v.wake_from).toEqual(["#ops", "@carol", "owner"]);
  // Null clears.
  expect((await ok(call(t.srv, "PATCH", path, t.bob, { about: null }))).about).toBeNull();
  await expectError(
    await call(t.srv, "PATCH", path, t.bob, { wake_from: ["everyone!"] }),
    400,
    "request.invalid",
  );
  // Roles are an admin's call, as for any member.
  await expectError(
    await call(t.srv, "PATCH", path, t.bob, { roles: ["lead"] }),
    403,
    "scope.forbidden",
  );
  expect((await ok(call(t.srv, "PATCH", path, t.alex, { roles: ["lead"] }))).roles).toEqual([
    "lead",
  ]);
});

test("the owner or an admin lists and revokes devices and pauses", async () => {
  const t = await team();
  const d = await agent(t, t.bob, "builder", 1);
  const devices = "/v1/projects/shop/agents/builder/devices";
  await expectError(await t.get(t.carol, devices), 403, "scope.forbidden");
  for (const who of [t.bob, t.alex]) {
    const item = (await ok(t.get(who, devices))).items?.[0] as Json;
    expect([item.id, item.name]).toEqual([d.device_id, "ram7"]);
    expect(String(item.fingerprint).startsWith("SHA256:")).toBe(true);
    // The key itself is never shown.
    expect("public_key" in item).toBe(false);
  }
  for (const verb of ["pause", "resume"]) {
    await expectError(
      await call(t.srv, "POST", `/v1/projects/shop/agents/builder/${verb}`, t.carol),
      403,
      "scope.forbidden",
    );
  }
  expect((await call(t.srv, "POST", "/v1/projects/shop/agents/builder/pause", t.alex)).status).toBe(
    204,
  );
  expect((await ok(t.get(t.bob, "/v1/projects/shop/agents/builder"))).paused).toBe(true);
  expect((await call(t.srv, "POST", "/v1/projects/shop/agents/builder/resume", t.bob)).status).toBe(
    204,
  );
  await session(t.srv, d);
  const one = `${devices}/${d.device_id.toLowerCase()}`;
  await expectError(await call(t.srv, "DELETE", one, t.carol), 403, "scope.forbidden");
  expect((await call(t.srv, "DELETE", one, t.bob)).status).toBe(204);
  await expectError(await call(t.srv, "DELETE", one, t.bob), 404, "address.not_found");
  expect(typeof ((await ok(t.get(t.bob, devices))).items?.[0] as Json).revoked_at).toBe("string");
});

test("service tokens are scoped, shown once and rotate", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  await ok(create(t, t.bob, { name: "builder" }));
  const path = (a: string) => `/v1/projects/shop/agents/${a}/service-tokens`;
  await expectError(
    await call(t.srv, "POST", path("builder"), t.bob, { scope: ["post:#ops"] }),
    400,
    "request.invalid",
  );
  await expectError(
    await call(t.srv, "POST", path("ci"), t.carol, { scope: ["post:#ops"] }),
    403,
    "scope.forbidden",
  );
  for (const bad of [{ scope: [] }, { scope: ["admin"] }, { scope: ["post:ci"] }]) {
    await expectError(await call(t.srv, "POST", path("ci"), t.bob, bad), 400, "request.invalid");
  }
  const v = await ok(call(t.srv, "POST", path("ci"), t.bob, { scope: ["post:#ops", "read:#*"] }));
  expect(String(v.token).startsWith(`hmu_s_${t.pid}_`)).toBe(true);
  const v2 = await ok(
    call(t.srv, "POST", path("ci"), t.bob, { scope: ["post:#ops"], rotate: true }),
  );
  expect(v2.token).not.toBe(v.token);
  // Services can't enroll devices.
  await expectError(
    await call(t.srv, "POST", "/v1/projects/shop/agents/ci/enrollment-codes", t.bob),
    403,
    "scope.forbidden",
  );
});

test("a refused mixed edit changes nothing", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "builder", about: "v1", skills: ["rust"] }));
  const path = "/v1/projects/shop/agents/builder";
  const before = await ok(t.get(t.bob, path));
  // The owner may edit the profile but not roles: all refused.
  await expectError(
    await call(t.srv, "PATCH", path, t.bob, {
      about: "changed",
      skills: ["go"],
      roles: ["developer"],
    }),
    403,
    "scope.forbidden",
  );
  // An admin may set roles but not the profile: all refused.
  await expectError(
    await call(t.srv, "PATCH", path, t.alex, { about: "admin's", roles: ["developer"] }),
    403,
    "scope.forbidden",
  );
  expect(await ok(t.get(t.bob, path))).toEqual(before);
});

test("agent create is idempotent", async () => {
  const t = await team();
  const post = (key: string, body: unknown) =>
    t.srv.send("/v1/projects/shop/agents", {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "Idempotency-Key": key,
        authorization: `Bearer ${t.bob}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const a = await ok(post("k1", { name: "builder", skills: ["rust"] }));
  const b = await ok(post("k1", { skills: ["rust"], name: "builder" }));
  // The replay is the stored reply, not name.taken.
  expect(b).toEqual(a);
  await expectError(await post("k1", { name: "other" }), 409, "idempotency.key_reused");
  await expectError(await t.get(t.bob, "/v1/projects/shop/agents/other"), 404, "address.not_found");
});
