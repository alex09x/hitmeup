/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /v1/worker/agents/{name}/off`: the machine tells the server an agent
// by API key is off.

import { expect, test } from "bun:test";
import { ACP, agent, agentsPath, at, machineOf, named, sessionOf } from "./catalog.ts";
import { testServer } from "./support.ts";
import { call, login, ok } from "./team.ts";

const off = (name: string) => `/v1/worker/agents/${name}/off`;

async function stand() {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 61);
  const key = { keychain: "hitmeup-off", budget_usd: 200 };
  await ok(
    call(s, "POST", agentsPath(m), owner, at(0, { ...agent("api-a", ACP, []), api_key: key })),
  );
  const c = await ok(call(s, "POST", agentsPath(m), owner, at(1, agent("plain", ACP, []))));
  return { s, owner, m, machine: await sessionOf(s, m), rev: c.rev as number };
}

test("c1: the off route disables an agent with the setting and bumps the revision", async () => {
  const { s, owner, m, machine, rev } = await stand();
  const c = await ok(call(s, "POST", off("api-a"), machine, { reason: "the credit is exhausted" }));
  expect(named(c, "api-a").enabled).toBe(false);
  expect(c.rev).toBe(rev + 1);
  expect(named(c, "plain").enabled).toBe(true);
  const seen = await ok(call(s, "GET", agentsPath(m), owner));
  expect(named(seen, "api-a").enabled).toBe(false);
  // Told again: still off, no new revision.
  const again = await ok(
    call(s, "POST", off("api-a"), machine, { reason: "the credit is exhausted" }),
  );
  expect(again.rev).toBe(rev + 1);
});

test("c1: an agent without the setting, an unknown one and a many-line reason are refused", async () => {
  const { s, m, machine, rev } = await stand();
  const plain = await call(s, "POST", off("plain"), machine, { reason: "no" });
  expect(plain.status).toBe(400);
  expect((await call(s, "POST", off("ghost"), machine, { reason: "no" })).status).toBe(404);
  const many = await call(s, "POST", off("api-a"), machine, { reason: "one\ntwo" });
  expect(many.status).toBe(400);
  expect((await call(s, "POST", off("api-a"), machine, { reason: "" })).status).toBe(400);
  const after = await ok(call(s, "GET", "/v1/worker/agents", machine));
  expect(after.rev).toBe(rev);
  expect(named(after, "api-a").enabled).toBe(true);
  expect(named(after, "plain").enabled).toBe(true);
  expect(m.id).toBeDefined();
});
