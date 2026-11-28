/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agent sessions over HTTP (hitmeup-server tests/agent_sessions.rs):
// aliases, racing renewals, token rotation and streams, the owner's
// account, and sign-in budgets by canonical id.

import { expect, test } from "bun:test";
import { disableAccount } from "@hitmeup/store/src/server/accounts.ts";
import { agent, challenge, create, renew, session, signedRenew } from "./agent.ts";
import { expectError, post } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";
import { closed, connect, recv, subscribe } from "./ws.ts";

const sess = (v: Json) => v.session as Json;

test("aliases are unique per agent and survive renewal", async () => {
  const t = await team();
  const d = await agent(t, t.bob, "builder", 1);
  const a = await session(t.srv, d);
  const b = await session(t.srv, d, { harness: "codex" });
  expect([sess(a).alias, sess(b).alias]).toEqual(["s1", "s2"]);
  const [c, exp] = await challenge(t.srv, d);
  const r = await ok(renew(t.srv, String(a.token), signedRenew(d, c, exp, null, a)));
  expect([sess(r).alias, sess(r).generation]).toEqual(["s1", 2]);
});

test("two renewals with one token have one winner", async () => {
  const t = await team();
  const d = await agent(t, t.bob, "builder", 1);
  const s = await session(t.srv, d);
  const tok = String(s.token);
  const [c1, e1] = await challenge(t.srv, d);
  const [c2, e2] = await challenge(t.srv, d);
  const [r1, r2] = await Promise.all([
    renew(t.srv, tok, signedRenew(d, c1, e1, null, s)),
    renew(t.srv, tok, signedRenew(d, c2, e2, null, s)),
  ]);
  expect([r1.status, r2.status].sort()).toEqual([200, 401]);
});

test("renewal ends streams of the old token", async () => {
  const t = await team();
  const d = await agent(t, t.bob, "builder", 1);
  const s = await session(t.srv, d);
  const tok = String(s.token);
  const ws = await connect(t.srv, tok);
  await subscribe(ws, ["inbox"]);
  const [c, e] = await challenge(t.srv, d);
  const fresh = await ok(renew(t.srv, tok, signedRenew(d, c, e, null, s)));
  expect(((await recv(ws)).error as Json).code).toBe("auth.invalid");
  await closed(ws);
  const ws2 = await connect(t.srv, String(fresh.token));
  await subscribe(ws2, ["inbox"]);
  ws2.socket.close();
});

test("a disabled owner account disables the agent", async () => {
  const t = await team();
  const tok = String((await session(t.srv, await agent(t, t.bob, "builder", 1))).token);
  await t.sent(tok, { chat: "dm:@dave", body: "hello" });
  // bob's service, with a live token.
  await ok(create(t, t.bob, { name: "ci", kind: "service" }));
  const svc = String(
    (
      await ok(
        call(t.srv, "POST", "/v1/projects/shop/agents/ci/service-tokens", t.bob, {
          scope: ["post:dm", "read:dm"],
        }),
      )
    ).token,
  );
  await t.sent(svc, { chat: "dm:@dave", body: "ci up" });
  const ws = await connect(t.srv, tok);
  await subscribe(ws, ["inbox"]);
  disableAccount(t.srv.db, t.accounts[0] ?? "", t.srv.clock.nowMs());
  // Both credentials stop at once, and so does the open stream at its next frame.
  for (const token of [tok, svc]) {
    await expectError(
      await t.send(token, { chat: "dm:@dave", body: "still?" }),
      401,
      "auth.invalid",
    );
  }
  await t.sent(t.dave, { chat: "dm:@builder", body: "you there?" });
  expect(((await recv(ws)).error as Json).code).toBe("auth.invalid");
  await closed(ws);
});

test("sign-in budgets count every spelling of one agent", async () => {
  const t = await team();
  const d = await agent(t, t.bob, "builder", 1);
  const spellings = ["builder", "BUILDER", "@builder", d.agent_id.toLowerCase()];
  // The enrollment in `agent` used 1 of the 30.
  for (let i = 0; i < 29; i++) {
    const body = { project: "SHOP", agent: spellings[i % spellings.length], code: "WRNG-CODE" };
    expect([i, (await post(t.srv, "/v1/enroll/challenge", body)).status]).toEqual([i, 401]);
  }
  const last = { project: t.pid, agent: d.agent_id, code: "WRNG-CODE" };
  await expectError(await post(t.srv, "/v1/enroll/challenge", last), 429, "rate_limit.auth");
  // Device ids in any case share one budget too.
  for (let i = 0; i < 30; i++) {
    const dev = i % 2 === 0 ? d.device_id : d.device_id.toLowerCase();
    const body = { project: t.pid, agent_id: d.agent_id, device_id: dev };
    expect([i, (await post(t.srv, "/v1/agent-auth/challenge", body)).ok]).toEqual([i, true]);
  }
  const body = { project: t.pid, agent_id: d.agent_id, device_id: d.device_id.toLowerCase() };
  await expectError(await post(t.srv, "/v1/agent-auth/challenge", body), 429, "rate_limit.auth");
});
