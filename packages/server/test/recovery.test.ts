/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Recovery (resumable, 15-minute session, rotation), passkey and recovery
// code management (hitmeup-server tests/recovery_pages.rs; its page cases
// are in pages.test.ts).

import { expect, test } from "bun:test";
import { softKey } from "./authenticator.ts";
import {
  approveCli,
  type Browser,
  bget,
  bpost,
  browser,
  copy,
  fresh,
  jsonOk,
  register,
  setup,
  signIn,
} from "./passkey-support.ts";
import { expectError, getAuth, type TestServer } from "./support.ts";

const redeem = (srv: TestServer, b: Browser, code: string) =>
  bpost(srv, b, "/v1/auth/recovery", { username: "alex", code });

const errorCode = (v: Awaited<ReturnType<typeof approveCli>>) =>
  "error" in v ? (v.error as { code: string }).code : null;

test("recovery survives a cancelled prompt and rotates the session", async () => {
  const [srv, token] = fresh();
  const [, , codes] = await setup(srv, token);

  const b = browser();
  await expectError(await redeem(srv, b, "AAAA-AAAA-AAAA-AAAA"), 401, "auth.invalid");
  const r = await redeem(srv, b, (codes[0] ?? "").toLowerCase());
  expect(r.status).toBe(204);
  expect(
    r.headers.getSetCookie().some((c) => c.startsWith("hmu_session=") && c.includes("Max-Age=900")),
  ).toBe(true);

  // A recovery session cannot approve devices; pages send it to /recover.
  expect(errorCode(await approveCli(srv, b))).toBe("auth.recovery_only");
  expect((await bget(srv, b, "/")).headers.get("location")).toBe("/recover");
  // Reloading /recover resumes at the registration step.
  expect(await (await bget(srv, b, "/recover")).text()).toContain('data-step="register"');

  // The user cancels the first prompt (begin, no finish), then retries.
  await jsonOk(await bpost(srv, b, "/v1/me/passkeys/begin", {}));
  const key = softKey();
  const begin = await jsonOk(await bpost(srv, b, "/v1/me/passkeys/begin", {}));
  const old = copy(b);
  expect((await bpost(srv, b, "/v1/me/passkeys/finish", register(srv, key, begin))).status).toBe(
    204,
  );
  expect(old.jar.get("hmu_session")).not.toBe(b.jar.get("hmu_session"));
  expect("token" in (await approveCli(srv, b))).toBe(true);
  expect(errorCode(await approveCli(srv, old))).toBe("auth.invalid");

  // The code worked once; the other nine still work; the new key signs in.
  await expectError(await redeem(srv, browser(), codes[0] ?? ""), 401, "auth.invalid");
  await jsonOk(await signIn(srv, browser(), key, "alex"));
});

test("recovery session expires after fifteen minutes", async () => {
  const [srv, token] = fresh();
  const [, , codes] = await setup(srv, token);
  const b = browser();
  expect((await redeem(srv, b, codes[1] ?? "")).status).toBe(204);
  srv.clock.advance(15 * 60 * 1000);
  await expectError(await bpost(srv, b, "/v1/me/passkeys/begin", {}), 401, "auth.invalid");
  expect(await (await bget(srv, b, "/recover")).text()).toContain('data-step="redeem"');
});

test("passkeys and recovery codes from CLI and browser", async () => {
  const [srv, token] = fresh();
  const [b, , codes] = await setup(srv, token);
  const cli = await approveCli(srv, b);
  if (!("token" in cli)) throw new Error(JSON.stringify(cli));

  let v = await jsonOk(await getAuth(srv, "/v1/me/passkeys", cli.token));
  let items = v.items as { id: string; name: string; last_used_at: string | null }[];
  expect([items.length, v.unused_recovery_codes, items[0]?.name]).toEqual([1, 10, "first passkey"]);
  expect(items[0]?.last_used_at).not.toBeNull();
  const first = items[0]?.id ?? "";

  // Add a second passkey from the browser, then remove the first by CLI.
  const begin = await jsonOk(await bpost(srv, b, "/v1/me/passkeys/begin", {}));
  const excluded = (begin.options as { publicKey: { excludeCredentials: unknown[] } }).publicKey;
  expect(excluded.excludeCredentials.length).toBe(1);
  const body = { ...register(srv, softKey(), begin), name: "  " };
  expect((await bpost(srv, b, "/v1/me/passkeys/finish", body)).status).toBe(204);
  const del = (id: string) =>
    srv.send(`/v1/me/passkeys/${id}`, {
      method: "DELETE",
      headers: { "Hmu-Version": "1", authorization: `Bearer ${cli.token}` },
    });
  expect((await del(first)).status).toBe(204);
  await expectError(await del(first), 404, "address.not_found");

  // New recovery codes replace the old set (browser path, with CSRF).
  v = await jsonOk(await bpost(srv, b, "/v1/me/recovery-codes", {}));
  const freshCodes = v.recovery_codes as string[];
  expect(freshCodes.length).toBe(10);
  await expectError(await redeem(srv, browser(), codes[2] ?? ""), 401, "auth.invalid");

  // Burn all ten new codes; then the last passkey can't be removed.
  for (const [i, c] of freshCodes.entries()) {
    // Stay under the recovery limit of 5 per username per 10 minutes.
    if (i % 4 === 0) srv.clock.advance(600_001);
    expect((await redeem(srv, browser(), c)).status).toBe(204);
  }
  v = await jsonOk(await getAuth(srv, "/v1/me/passkeys", cli.token));
  items = v.items as { id: string; name: string; last_used_at: string | null }[];
  expect([items.length, items[0]?.name, items[0]?.last_used_at]).toEqual([1, "passkey", null]);
  await expectError(await del(items[0]?.id ?? ""), 409, "auth.last_passkey");
  // Without CSRF the browser can't issue codes.
  const noCsrf = copy(b);
  noCsrf.jar.delete("hmu_csrf");
  await expectError(await bpost(srv, noCsrf, "/v1/me/recovery-codes", {}), 403, "auth.csrf");
});
