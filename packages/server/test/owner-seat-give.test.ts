/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The give-seat operation: POST …/groups/{g}/owner-seat seats an agent's owner
// as member, and only that. Dave owns the agent `spy`; he has no seat in #ops.

import { expect, test } from "bun:test";
import { create } from "./agent.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const PATH = "/v1/projects/shop/groups/ops";

/** A team where dave owns the agent `spy` and has no seat in #ops. */
async function setup(): Promise<Team> {
  const t = await team();
  await ok(create(t, t.dave, { name: "spy" }));
  return t;
}

const give = (t: Team, who: string, agent = "spy") =>
  call(t.srv, "POST", `${PATH}/owner-seat`, who, { agent });

/** The role of `name` in #ops, or null. */
async function seat(t: Team, name: string): Promise<string | null> {
  const g = await ok(call(t.srv, "GET", PATH, t.alex));
  return ((g.members as Json[]).find((m) => m.name === name)?.role as string | undefined) ?? null;
}

test("a project admin gives the owner a member seat", async () => {
  const t = await setup();
  expect(await seat(t, "dave")).toBeNull();
  const r = await ok(give(t, t.alex));
  expect([r.outcome, r.agent]).toEqual(["given", "spy"]);
  expect(await seat(t, "dave")).toBe("member");
  // Asking again changes nothing.
  expect((await ok(give(t, t.alex))).outcome).toBe("unchanged");
});

test("a group admin gives the owner a member seat", async () => {
  const t = await setup();
  await t.join("ops", "carol", "admin");
  const r = await ok(give(t, t.carol, "@spy"));
  expect(r.outcome).toBe("given");
  expect(await seat(t, "dave")).toBe("member");
});

test("a caller who may not add members is refused and no seat is created", async () => {
  const t = await setup();
  await expectError(await give(t, t.bob), 403, "scope.forbidden");
  await expectError(await give(t, t.dave), 403, "scope.forbidden");
  expect(await seat(t, "dave")).toBeNull();
});

test("a reader seat is not changed; the refusal carries the reason and the command", async () => {
  const t = await setup();
  await t.join("ops", "dave", "reader");
  const e = await expectError(await give(t, t.alex), 403, "scope.owner_lacks_rights");
  expect(String(e.error.message)).toContain("only a reader seat");
  expect(String(e.error.message)).toContain("hmu group add ops dave --role member");
  expect(e.error.hint).toBe("Run: hmu group add ops dave --role member");
  expect(await seat(t, "dave")).toBe("reader");
});

test("an existing admin, member or sponsor seat is left as it is", async () => {
  for (const role of ["admin", "member", "sponsor"]) {
    const t = await setup();
    await t.join("ops", "dave", role);
    const r = await ok(give(t, t.alex));
    expect(r.outcome).toBe("unchanged");
    expect(await seat(t, "dave")).toBe(role);
  }
});

test("an owner who is not a project member is refused with the add-to-project command", async () => {
  const t = await setup();
  await ok(call(t.srv, "DELETE", "/v1/projects/shop/members/dave", t.alex));
  const e = await expectError(await give(t, t.alex), 403, "scope.owner_lacks_rights");
  expect(String(e.error.message)).toContain("not a member of this project");
  expect(e.error.hint).toBe("Run: hmu invite --role member");
  expect(await seat(t, "dave")).toBeNull();
});

test("a person is not an agent", async () => {
  const t = await setup();
  await expectError(await give(t, t.alex, "bob"), 400, "request.invalid");
});
