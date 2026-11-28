/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Passkey setup and sign-in end to end with a software passkey
// (hitmeup-server tests/passkeys.rs).

import { expect, test } from "bun:test";
import { get, softKey } from "./authenticator.ts";
import {
  approveCli,
  assertion,
  bget,
  bpost,
  browser,
  copy,
  fresh,
  jsonOk,
  register,
  setup,
  setupBegin,
} from "./passkey-support.ts";
import { expectError, getAuth } from "./support.ts";

test("setup then CLI login end to end", async () => {
  const [srv, token] = fresh();
  expect((await bget(srv, browser(), `/setup/${token}`)).status).toBe(200);
  const [b] = await setup(srv, token);
  const cli = await approveCli(srv, b);
  if (!("token" in cli)) throw new Error(JSON.stringify(cli));
  const me = await jsonOk(await getAuth(srv, "/v1/me", cli.token));
  expect((me.account as { username: string }).username).toBe("alex");

  // Setup is closed now, for begin and the page.
  const other = browser();
  await expectError(await setupBegin(srv, other, token, "eve"), 409, "setup.already_done");
  expect((await bget(srv, other, `/setup/${token}`)).status).toBe(409);
});

test("setup finish needs the same browser and runs once", async () => {
  const [srv, token] = fresh();
  const b = browser();
  const key = softKey();
  const begin = await jsonOk(await setupBegin(srv, b, token, "alex"));
  const body = register(srv, key, begin);
  const finish = `/v1/setup/${token}/passkey/finish`;

  // Another browser (no ceremony cookie, or a different one) is rejected.
  const thief = browser();
  await expectError(await bpost(srv, thief, finish, body), 401, "auth.ceremony_invalid");
  thief.jar.set("hmu_ceremony", "forged");
  await expectError(await bpost(srv, thief, finish, body), 401, "auth.ceremony_invalid");
  // A wrong setup token with the right browser is rejected too.
  const r = await bpost(srv, copy(b), "/v1/setup/nope/passkey/finish", body);
  await expectError(r, 401, "auth.ceremony_invalid");

  // The rejections consumed nothing; the real finish works once.
  const b3 = copy(b);
  await jsonOk(await bpost(srv, b, finish, body));
  await expectError(await bpost(srv, b3, finish, body), 409, "setup.already_done");
});

test("passkey login and logout", async () => {
  const [srv, token] = fresh();
  const [, key] = await setup(srv, token);

  const b = browser();
  for (const bad of ["nobody", "Not A Name", "x".repeat(70)]) {
    const r = await bpost(srv, b, "/v1/auth/passkey/begin", { username: bad });
    await expectError(r, 401, "auth.invalid");
  }
  const body = await assertion(srv, b, key, "alex");
  const replay = copy(b);
  const v = await jsonOk(await bpost(srv, b, "/v1/auth/passkey/finish", body));
  expect((v.account as { username: string }).username).toBe("alex");
  const r = await bpost(srv, replay, "/v1/auth/passkey/finish", body);
  await expectError(r, 401, "auth.ceremony_invalid");

  expect("token" in (await approveCli(srv, b))).toBe(true);
  expect((await bget(srv, b, "/")).status).toBe(200);
  expect((await bpost(srv, b, "/v1/auth/logout", {})).status).toBe(204);
  expect(b.jar.has("hmu_session")).toBe(false);
  expect((await bget(srv, b, "/")).status).toBe(303);
});

test("a wrong signature or another origin is not accepted", async () => {
  const [srv, token] = fresh();
  const [, key] = await setup(srv, token);
  const b = browser();
  const body = await assertion(srv, b, key, "alex");
  const cred = body.credential as { response: { signature: string } };
  const bad = {
    ...body,
    credential: { ...cred, response: { ...cred.response, signature: "AAAA" } },
  };
  await expectError(
    await bpost(srv, copy(b), "/v1/auth/passkey/finish", bad),
    401,
    "auth.challenge_invalid",
  );

  const evil = browser();
  const begin = await jsonOk(
    await bpost(srv, evil, "/v1/auth/passkey/begin", { username: "alex" }),
  );
  const a = get(key, begin.options as Record<string, unknown>, "https://evil.example", "localhost");
  const r = await bpost(srv, evil, "/v1/auth/passkey/finish", {
    ceremony_id: begin.ceremony_id,
    credential: a,
  });
  await expectError(r, 401, "auth.challenge_invalid");
  // An unknown passkey is refused the same way.
  const other = browser();
  const stranger = await assertion(srv, other, softKey(), "alex");
  await expectError(
    await bpost(srv, other, "/v1/auth/passkey/finish", stranger),
    401,
    "auth.challenge_invalid",
  );
});

test("decisions are rate limited", async () => {
  const [srv, token] = fresh();
  const [b] = await setup(srv, token);
  const body = { user_code: "ZZZZ-ZZZZ", decision: "deny" };
  for (let i = 0; i < 10; i++) {
    expect((await bpost(srv, b, "/v1/auth/device/decision", body)).status).toBe(409);
  }
  await expectError(await bpost(srv, b, "/v1/auth/device/decision", body), 429, "rate_limit.auth");
});
