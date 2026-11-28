/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Device-code login end to end (hitmeup-server tests/device_code.rs). The
// approval page (`/device`) comes with the pages; its check in the desktop
// test waits for them.

import { expect, test } from "bun:test";
import { decide, expectError, getAuth, post, startLogin, testServer } from "./support.ts";

test("the version header and the error shape", async () => {
  const srv = testServer();
  let r = await srv.send("/v1/me");
  const v = await expectError(r, 426, "protocol.version");
  expect(typeof v.error.message === "string" && typeof v.error.hint === "string").toBe(true);
  expect(v.error.retryable).toBe(false);
  expect(v.error.docs).toBe("https://hitmeup.sh/errors/protocol.version");
  r = await srv.send("/v1/me", { headers: { "Hmu-Version": "2" } });
  await expectError(r, 426, "protocol.version");
  await expectError(await post(srv, "/v1/auth/device", { client: "" }), 400, "request.invalid");
  await expectError(
    await srv.send("/v1/me", { headers: { "Hmu-Version": "1" } }),
    401,
    "auth.required",
  );
  await expectError(await getAuth(srv, "/v1/me", "nope"), 401, "auth.invalid");
  // An unknown path is a plain 404, inside the gate: it names the web version too.
  const none = await srv.send("/v1/nothing");
  expect([none.status, await none.text(), none.headers.has("hmu-web-version")]).toEqual([
    404,
    "",
    true,
  ]);
});

test("approve flow with slow down and single use", async () => {
  const srv = testServer();
  const acc = srv.createAccount("alex");
  const b = srv.browserLogin(acc.id, "full");
  const r = await post(srv, "/v1/auth/device", { client: "hmu/0.1.0", device_name: "laptop" });
  const v = (await r.json()) as Record<string, unknown>;
  const dc = String(v.device_code);
  const uc = String(v.user_code);
  expect(uc.length).toBe(9);
  expect([v.interval_s, v.expires_in_s]).toEqual([5, 600]);
  expect(v.verification_url).toBe(`${srv.publicUrl}/device?code=${uc}`);

  const tok = { device_code: dc };
  await expectError(await post(srv, "/v1/auth/device/token", tok), 428, "auth.pending");
  const fast = await post(srv, "/v1/auth/device/token", tok);
  expect(fast.headers.has("retry-after")).toBe(true);
  await expectError(fast, 429, "auth.slow_down");

  // Lower case, no dash: the code is normalized.
  const typed = uc.replace("-", "").toLowerCase();
  expect((await decide(srv, b, typed, "approve")).status).toBe(204);
  await expectError(await decide(srv, b, uc, "deny"), 409, "auth.consumed");

  srv.clock.advance(15_000);
  const ok = await post(srv, "/v1/auth/device/token", tok);
  expect(ok.status).toBe(200);
  const t = (await ok.json()) as {
    token: string;
    account: { username: string };
    device: Record<string, string>;
  };
  expect(t.token.length).toBe(43);
  expect(t.account.username).toBe("alex");
  expect([t.device.name, t.device.client, t.device.kind]).toEqual(["laptop", "hmu/0.1.0", "cli"]);

  srv.clock.advance(15_000);
  await expectError(await post(srv, "/v1/auth/device/token", tok), 409, "auth.consumed");
  expect((await getAuth(srv, "/v1/me", t.token)).status).toBe(200);
});

test("the desktop app signs in as a desktop device", async () => {
  const srv = testServer();
  const b = srv.browserLogin(srv.createAccount("alex").id, "full");
  // A device-code login can never make a browser device.
  const browser = { client: "hmu-desktop/0.1.0", device_name: "mac", kind: "browser" };
  await expectError(await post(srv, "/v1/auth/device", browser), 400, "request.invalid");
  const started = await post(srv, "/v1/auth/device", { ...browser, kind: "desktop" });
  const v = (await started.json()) as { device_code: string; user_code: string };
  expect((await decide(srv, b, v.user_code, "approve")).status).toBe(204);
  srv.clock.advance(15_000);
  const t = (await (
    await post(srv, "/v1/auth/device/token", { device_code: v.device_code })
  ).json()) as {
    device: Record<string, string>;
  };
  expect([t.device.kind, t.device.client]).toEqual(["desktop", "hmu-desktop/0.1.0"]);
});

test("deny, expiry and unknown", async () => {
  const srv = testServer();
  const b = srv.browserLogin(srv.createAccount("alex").id, "full");
  let [dc, uc] = await startLogin(srv);
  expect((await decide(srv, b, uc, "deny")).status).toBe(204);
  await expectError(
    await post(srv, "/v1/auth/device/token", { device_code: dc }),
    403,
    "auth.denied",
  );

  [dc, uc] = await startLogin(srv);
  srv.clock.advance(601_000);
  await expectError(
    await post(srv, "/v1/auth/device/token", { device_code: dc }),
    410,
    "auth.expired",
  );
  await expectError(await decide(srv, b, uc, "approve"), 410, "auth.expired");

  await expectError(
    await post(srv, "/v1/auth/device/token", { device_code: "unknown" }),
    401,
    "auth.invalid",
  );
  await expectError(await decide(srv, b, "ZZZZ-ZZZZ", "approve"), 409, "auth.consumed");
  await expectError(await decide(srv, b, uc, "maybe"), 400, "request.invalid");
});

test("a decision needs CSRF, full scope and a session", async () => {
  const srv = testServer();
  const acc = srv.createAccount("alex");
  const full = srv.browserLogin(acc.id, "full");
  const [, uc] = await startLogin(srv);
  const noCsrf = await srv.send("/v1/auth/device/decision", {
    method: "POST",
    headers: { "Hmu-Version": "1", cookie: full.cookie, "content-type": "application/json" },
    body: JSON.stringify({ user_code: uc, decision: "approve" }),
  });
  await expectError(noCsrf, 403, "auth.csrf");
  await expectError(await decide(srv, { ...full, csrf: "wrong" }, uc, "approve"), 403, "auth.csrf");
  const rec = srv.browserLogin(acc.id, "recovery");
  await expectError(await decide(srv, rec, uc, "approve"), 403, "auth.recovery_only");
  await expectError(
    await decide(srv, { ...full, cookie: "other=1" }, uc, "approve"),
    401,
    "auth.required",
  );
  await expectError(
    await decide(srv, { ...full, cookie: "hmu_session=forged" }, uc, "approve"),
    401,
    "auth.invalid",
  );
  // The code is still pending after all the rejected attempts.
  expect((await decide(srv, full, uc, "approve")).status).toBe(204);
});

test("decisions are rate limited per browser", async () => {
  const srv = testServer();
  const b = srv.browserLogin(srv.createAccount("alex").id, "full");
  for (let i = 0; i < 10; i += 1) await decide(srv, b, "ZZZZ-ZZZZ", "approve");
  const r = await decide(srv, b, "ZZZZ-ZZZZ", "approve");
  expect(r.headers.get("retry-after")).not.toBeNull();
  await expectError(r, 429, "rate_limit.auth");
});
