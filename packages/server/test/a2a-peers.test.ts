/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A peers over the API (hitmeup-server tests/a2a_peers.rs): an owner or
// admin issues a peer and its credential (shown once, never valid on /v1);
// the agent's owner exposes the agent; the gateway's check holds only while
// the credential, its issuer, the exposure, its owner's account and the agent
// all hold.

import { expect, test } from "bun:test";
import { listPrincipals } from "@hitmeup/store/src/project/principals.ts";
import { disableAccount } from "@hitmeup/store/src/server/accounts.ts";
import { call as gateway } from "../src/a2a/auth.ts";
import { getProjectDb } from "../src/projects.ts";
import { agent } from "./agent.ts";
import { call, type Json, ok, team } from "./team.ts";

test("an issued peer reaches only an exposed live agent and nothing else", async () => {
  const t = await team();
  const builder = (await agent(t, t.bob, "builder", 1)).agent_id;
  const peers = "/v1/projects/shop/a2a-peers";
  // Only an owner or admin issues.
  expect((await call(t.srv, "POST", peers, t.bob, { name: "acme" })).status).toBe(403);
  const r = await call(t.srv, "POST", peers, t.alex, { name: "acme" });
  expect(r.status).toBe(201);
  const token = String(((await r.json()) as Json).token);
  expect(token.startsWith(`hmu_x_${t.pid}_`)).toBe(true);
  // Never valid on /v1.
  expect((await call(t.srv, "GET", "/v1/projects/shop/groups", token)).status).toBe(401);
  // Only the agent's owner exposes it.
  const expose = "/v1/projects/shop/agents/builder/a2a/acme";
  expect((await call(t.srv, "PUT", expose, t.alex)).status).toBe(403);
  expect((await call(t.srv, "PUT", expose, t.bob)).status).toBe(204);
  const listed = await ok(t.get(t.alex, peers));
  expect(((listed.items as Json[])[0] as Json).agents).toEqual([builder]);
  // The gateway's check.
  const live = (a: string, tok = token) => {
    try {
      gateway(t.srv.state, t.pid, a, tok);
      return true;
    } catch {
      return false;
    }
  };
  expect(live(builder)).toBe(true);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const bob = listPrincipals(db).find((p) => p.name === "bob")?.id ?? "";
  expect(bob).not.toBe("");
  expect(live(bob)).toBe(false);
  expect(live(builder, "hmu_x_01J0000000000000000000000Z_x")).toBe(false);
  // Unexposed: refused; exposed again: live.
  await ok(call(t.srv, "DELETE", expose, t.bob));
  expect(live(builder)).toBe(false);
  await ok(call(t.srv, "PUT", expose, t.bob));
  expect(live(builder)).toBe(true);
  // Another peer, revoked: refused.
  const beta = String((await ok(call(t.srv, "POST", peers, t.alex, { name: "beta" }))).token);
  await ok(call(t.srv, "PUT", "/v1/projects/shop/agents/builder/a2a/beta", t.bob));
  expect(live(builder, beta)).toBe(true);
  await ok(call(t.srv, "DELETE", `${peers}/beta`, t.alex));
  expect(live(builder, beta)).toBe(false);
  // The exposing owner's account disabled: refused.
  disableAccount(t.srv.db, t.accounts[0] ?? "", t.srv.clock.nowMs());
  expect(live(builder)).toBe(false);
});
