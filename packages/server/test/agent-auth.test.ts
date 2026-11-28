/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agent enrollment and sign-in (hitmeup-server tests/agent_auth.rs).

import { expect, test } from "bun:test";
import { ENROLL_DOMAIN, enrollMessage, SESSION_DOMAIN } from "@hitmeup/proto";
import { sessionByToken } from "@hitmeup/store/src/project/agent-sessions.ts";
import { getProjectDb } from "../src/projects.ts";
import { hash } from "../src/secret.ts";
import {
  agent,
  challenge,
  code,
  create,
  type Device,
  enroll,
  key,
  publicKey,
  renew,
  session,
  sign,
  signed,
  signedFor,
} from "./agent.ts";
import { expectError, post } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const errorCode = (e: unknown) => ((e as Json).error as Json).code;

async function failing(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("it succeeded");
}

test("a code enrolls one device once", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "builder" }));
  const c = await code(t, t.bob, "builder");
  const d = await enroll(t.srv, "shop", "builder", c.toLowerCase(), key(1));
  expect(d.project_id).toBe(t.pid);
  expect(errorCode(await failing(enroll(t.srv, "shop", "builder", c, key(2))))).toBe(
    "enroll.code_invalid",
  );
  // A code is bound to its agent.
  await ok(create(t, t.bob, { name: "writer" }));
  const c2 = await code(t, t.bob, "builder");
  expect(errorCode(await failing(enroll(t.srv, "shop", "writer", c2, key(3))))).toBe(
    "enroll.code_invalid",
  );
});

test("the proof must cover this nonce, key and agent", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "builder" }));
  const c = await code(t, t.bob, "builder");
  const ch = (await (
    await post(t.srv, "/v1/enroll/challenge", { project: "shop", agent: "builder", code: c })
  ).json()) as Json;
  const [k, wrong] = [key(1), key(9)];
  const pk = publicKey(k);
  const good = enrollMessage(
    String(ch.server_id),
    String(ch.project_id),
    String(ch.agent_id),
    String(ch.nonce),
    pk,
  );
  const body = (proof: string, pub: string, extra: Json = {}) => ({
    project: "shop",
    agent: "builder",
    code: c,
    nonce: ch.nonce,
    public_key: pub,
    device_name: "ram7",
    store: "file",
    proof,
    ...extra,
  });
  // Signed by another key; a session-domain string; the right string for another key.
  const sessionDomain = good.replace(ENROLL_DOMAIN, SESSION_DOMAIN);
  for (const [proof, pub] of [
    [sign(wrong, good), pk],
    [sign(k, sessionDomain), pk],
    [sign(k, good), publicKey(wrong)],
  ] as const) {
    await expectError(
      await post(t.srv, "/v1/enroll", body(proof, pub)),
      401,
      "auth.challenge_invalid",
    );
  }
  expect((await post(t.srv, "/v1/enroll", body(sign(k, good), pk))).status).toBe(201);
  for (const bad of [{ store: "cloud" }, { device_name: "" }, { public_key: "AAAA" }]) {
    await expectError(
      await post(t.srv, "/v1/enroll", body(sign(k, good), pk, bad)),
      400,
      "request.invalid",
    );
  }
});

test("codes lock after five attempts and expire", async () => {
  const t = await team();
  await ok(create(t, t.bob, { name: "builder" }));
  const c = await code(t, t.bob, "builder");
  for (let i = 0; i < 5; i++) {
    expect(errorCode(await failing(enroll(t.srv, "shop", "builder", "WRNG-CODE", key(1))))).toBe(
      "enroll.code_invalid",
    );
  }
  // Locked by guessing.
  expect(errorCode(await failing(enroll(t.srv, "shop", "builder", c, key(1))))).toBe(
    "enroll.code_invalid",
  );
  const c2 = await code(t, t.bob, "builder");
  t.srv.clock.advance(10 * 60 * 1000 + 1);
  // Expired.
  expect(errorCode(await failing(enroll(t.srv, "shop", "builder", c2, key(1))))).toBe(
    "enroll.code_invalid",
  );
});

test("sessions need a fresh signed challenge", async () => {
  const t = await team();
  const d = await agent(t, t.bob, "builder", 1);
  const binding = { harness: "claude", session: "abc" };
  const s = await session(t.srv, d, binding);
  expect(String(s.token).startsWith(`hmu_a_${t.pid}_`)).toBe(true);
  const view = s.session as Json;
  expect([view.generation, view.binding, view.alias, view.label]).toEqual([
    1,
    binding,
    "s1",
    "ram7",
  ]);
  // A challenge is single use, signed for its binding, and expires.
  const [c, exp] = await challenge(t.srv, d);
  // The signature covers the binding: swapping it after signing fails (and doesn't use up the challenge).
  const tampered = { ...signed(d, c, exp), binding: { harness: "evil" } };
  await expectError(
    await post(t.srv, "/v1/agent-auth/session", tampered),
    401,
    "auth.challenge_invalid",
  );
  await expectError(
    await post(t.srv, "/v1/agent-auth/session", { challenge: c, signature: "AA", binding: [1] }),
    400,
    "request.invalid",
  );
  const body = signed(d, c, exp);
  await ok(post(t.srv, "/v1/agent-auth/session", body));
  await expectError(
    await post(t.srv, "/v1/agent-auth/session", body),
    401,
    "auth.challenge_invalid",
  );
  const [c2, exp2] = await challenge(t.srv, d);
  t.srv.clock.advance(61_000);
  await expectError(
    await post(t.srv, "/v1/agent-auth/session", signed(d, c2, exp2)),
    401,
    "auth.challenge_invalid",
  );
  // Garbage challenges.
  for (const g of ["nope", "hmu_c_01JD7K3N8P5Q2R9S4T6V8W0X1Y_x", `hmu_a_${t.pid}_x`]) {
    await expectError(
      await post(t.srv, "/v1/agent-auth/session", { challenge: g, signature: "AA" }),
      401,
      "auth.challenge_invalid",
    );
  }
});

/** Renew `bearer` with a fresh challenge of `d`, signed for its session as it is now (if it still lives). */
async function renewed(t: Team, d: Device, bearer: string, binding: unknown) {
  const [c, exp] = await challenge(t.srv, d);
  const s = sessionByToken(
    getProjectDb(t.srv.state.projects, t.pid),
    hash(bearer),
    t.srv.clock.nowMs(),
  );
  const body =
    s === null
      ? signed(d, c, exp, binding)
      : signedFor(d, c, exp, binding, { op: "renew", sessionId: s.id, generation: s.generation });
  return renew(t.srv, bearer, body);
}

test("renewal rotates the token and keeps the binding", async () => {
  const t = await team();
  const d = await agent(t, t.bob, "builder", 1);
  const binding = { harness: "claude" };
  const s = await session(t.srv, d, binding);
  const first = String(s.token);
  await expectError(await renewed(t, d, first, null), 401, "auth.challenge_invalid");
  const v = await ok(renewed(t, d, first, binding));
  expect([(v.session as Json).id, (v.session as Json).generation]).toEqual([
    (s.session as Json).id,
    2,
  ]);
  const next = String(v.token);
  expect(next).not.toBe(first);
  await expectError(await renewed(t, d, first, binding), 401, "auth.invalid");
  // Another device's challenge can't renew this session.
  const d2 = await enroll(t.srv, "shop", "builder", await code(t, t.bob, "builder"), key(2));
  await expectError(await renewed(t, d2, next, binding), 401, "auth.challenge_invalid");
  // A body without a challenge is invalid.
  expect((await renew(t.srv, "", {})).status).toBe(400);
  await ok(renewed(t, d, next, binding));
});

test("revoked devices and paused agents can't sign in", async () => {
  const t = await team();
  const d = await agent(t, t.bob, "builder", 1);
  const path = (v: string) => `/v1/projects/shop/agents/builder/${v}`;
  const first = String((await session(t.srv, d)).token);
  await call(t.srv, "POST", path("pause"), t.bob);
  expect(errorCode(await failing(challenge(t.srv, d)))).toBe("auth.invalid");
  await call(t.srv, "POST", path("resume"), t.bob);
  await expectError(await renewed(t, d, first, null), 401, "auth.invalid");
  await session(t.srv, d);
  await call(t.srv, "DELETE", `${path("devices")}/${d.device_id}`, t.bob);
  // A revoked device is told apart from a paused agent (only it may be replaced by a new enrollment).
  expect(errorCode(await failing(challenge(t.srv, d)))).toBe("auth.device_revoked");
});
