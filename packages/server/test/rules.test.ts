/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rules of a project over the API: read by a member, saved by an owner
// or admin, the history with author and time, the limits of the proto
// schemas, and the change event a save sends.

import { expect, test } from "bun:test";
import { RULES_KEYS_MAX, RULES_TEXT_ERROR, RULES_TEXT_MAX } from "@hitmeup/proto";
import { subscribe } from "../src/hub.ts";
import { get, send } from "./board.ts";
import { expectError } from "./support.ts";
import { call, login, ok, team } from "./team.ts";

const RULES = { base: 0, text: "Run bun test.", keys: ["release-runbook"] };

test("a project without rules reads as revision 0, for a member too", async () => {
  const t = await team();
  for (const who of [t.alex, t.bob]) {
    expect(await get(t, who, "/rules")).toEqual({
      revision: 0,
      text: "",
      keys: [],
      author: null,
      at: null,
    });
  }
  expect(await get(t, t.bob, "/rules/revisions")).toEqual({ current: null, revisions: [] });
});

test("an owner and an admin save; a member and an outsider are refused", async () => {
  const t = await team();
  const saved = await ok(send(t, "PUT", t.alex, "/rules", RULES));
  expect(saved).toMatchObject({ revision: 1, author: "alex", text: RULES.text, keys: RULES.keys });
  expect(typeof saved.at).toBe("string");
  expect(await get(t, t.bob, "/rules")).toEqual(saved);

  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/carol", t.alex, { role: "admin" }));
  const next = { base: 1, text: "Run bun test, then bun run check.", keys: [] };
  expect(await ok(send(t, "PUT", t.carol, "/rules", next))).toMatchObject({
    revision: 2,
    author: "carol",
  });

  for (const who of [t.bob, t.dave]) {
    await expectError(
      await send(t, "PUT", who, "/rules", { ...next, base: 2 }),
      403,
      "scope.forbidden",
    );
  }
  // An outsider is refused with the same code (reading stays not found for them).
  const [eve] = login(t.srv, "eve");
  await expectError(
    await send(t, "PUT", eve, "/rules", { ...next, base: 2 }),
    403,
    "scope.forbidden",
  );
  // Nothing was changed by them.
  expect((await get(t, t.alex, "/rules")).revision).toBe(2);
});

test("the revisions route lists the history with author and time", async () => {
  const t = await team();
  await ok(send(t, "PUT", t.alex, "/rules", RULES));
  await ok(send(t, "PUT", t.alex, "/rules", { base: 1, text: "Second.", keys: [] }));
  // The same text and keys again add no revision.
  await ok(send(t, "PUT", t.alex, "/rules", { base: 1, text: "Second.", keys: [] }));
  const h = await get(t, t.bob, "/rules/revisions");
  const list = h.revisions as Record<string, unknown>[];
  expect(list.map((r) => [r.revision, r.author, r.text])).toEqual([
    [2, "alex", "Second."],
    [1, "alex", RULES.text],
  ]);
  for (const r of list) expect(Number.isNaN(Date.parse(String(r.at)))).toBe(false);
  expect(h.current).toEqual(list[0]);
});

test("a save over a newer revision is stale and changes nothing", async () => {
  const t = await team();
  await ok(send(t, "PUT", t.alex, "/rules", RULES));
  await expectError(
    await send(t, "PUT", t.alex, "/rules", { base: 0, text: "Other.", keys: [] }),
    409,
    "work.stale",
  );
  expect((await get(t, t.alex, "/rules")).text).toBe(RULES.text);
});

test("invalid bodies get the error texts of the proto schemas", async () => {
  const t = await team();
  const bad = async (body: unknown, text: string) => {
    const e = await expectError(
      await send(t, "PUT", t.alex, "/rules", body),
      400,
      "request.invalid",
    );
    expect(String(e.error.message)).toContain(text);
  };
  await bad({ base: 0, text: "x".repeat(RULES_TEXT_MAX + 1), keys: [] }, RULES_TEXT_ERROR);
  await bad(
    { base: 0, text: "", keys: ["Bad Key"] },
    "An entry key is lowercase letters, digits and dashes, starting with a letter or digit, up to 128 characters.",
  );
  await bad({ base: 0, text: "", keys: ["a", "a"] }, "Each entry key is named once.");
  const many = Array.from({ length: RULES_KEYS_MAX + 1 }, (_, i) => `key-${i}`);
  await bad({ base: 0, text: "", keys: many }, "Rules name at most 32 knowledge-base entry keys.");
  expect((await get(t, t.alex, "/rules")).revision).toBe(0);
});

test("a save sends the change event of the project; one that changes nothing does not", async () => {
  const t = await team();
  let events = 0;
  const off = subscribe(t.srv.state.hub, (id) => {
    if (id === t.pid) events += 1;
  });
  await ok(send(t, "PUT", t.alex, "/rules", RULES));
  expect(events).toBe(1);
  await ok(send(t, "PUT", t.alex, "/rules", { ...RULES, base: 1 }));
  expect(events).toBe(1);
  off();
});
