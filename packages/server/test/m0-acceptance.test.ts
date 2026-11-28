/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Independent M0 acceptance through the real `hmud init` and the public HTTP
// API (hitmeup-server tests/m0_acceptance.rs): no account, credential or
// session is written through store fixtures.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { manualClock } from "../src/clock.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { softKey } from "./authenticator.ts";
import {
  type Browser,
  bpost,
  browser,
  jsonOk,
  register,
  setupBegin,
  signIn,
} from "./passkey-support.ts";
import { expectError, getAuth, post, type TestServer, tempDir, testServer } from "./support.ts";

type Json = Record<string, unknown>;

/** The complete device-code exchange, with a poll before the approval: the token and the device id. */
async function enrollCli(srv: TestServer, b: Browser, name: string): Promise<[string, string]> {
  const started = await jsonOk(
    await post(srv, "/v1/auth/device", { client: "m0-acceptance", device_name: name }),
  );
  const polling = { device_code: started.device_code };
  const pending = await expectError(
    await post(srv, "/v1/auth/device/token", polling),
    428,
    "auth.pending",
  );
  const wait = Number(pending.error.retry_after_s);
  expect(wait).toBeGreaterThan(0);
  const decision = await bpost(srv, b, "/v1/auth/device/decision", {
    user_code: started.user_code,
    decision: "approve",
  });
  expect(decision.status).toBe(204);
  srv.clock.advance(wait * 1000);
  const issued = await jsonOk(await post(srv, "/v1/auth/device/token", polling));
  const device = issued.device as Json;
  expect(device.name).toBe(name);
  return [String(issued.token), String(device.id)];
}

test("bootstrap, login, whoami, revoke and restart", async () => {
  const dir = tempDir();
  const initialized = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../src/main.ts"), "init"],
    {
      env: { ...process.env, HMUD_DATA_DIR: dir, HMUD_PUBLIC_URL: DEFAULT_CONFIG.public_url },
      stderr: "pipe",
    },
  );
  expect(initialized.exitCode).toBe(0);
  const link = initialized.stdout
    .toString()
    .split("\n")
    .find((l) => l.startsWith(`${DEFAULT_CONFIG.public_url}/setup/`));
  if (link === undefined) throw new Error(`no setup link: ${initialized.stdout.toString()}`);
  const setupToken = link.slice(link.lastIndexOf("/") + 1);
  const clock = manualClock();
  let srv = testServer(dir, clock);
  const b = browser();
  const key = softKey();

  const begin = await jsonOk(await setupBegin(srv, b, setupToken, "acceptance-owner"));
  const created = await jsonOk(
    await bpost(srv, b, `/v1/setup/${setupToken}/passkey/finish`, register(srv, key, begin)),
  );
  const accountId = String((created.account as Json).id);
  expect((created.recovery_codes as unknown[]).length).toBe(10);

  // A fresh sign-in must work independently of the session issued at setup.
  expect((await bpost(srv, b, "/v1/auth/logout", {})).status).toBe(204);
  const signedIn = await jsonOk(await signIn(srv, b, key, "acceptance-owner"));
  expect((signedIn.account as Json).id).toBe(accountId);

  const [revoked, revokedId] = await enrollCli(srv, b, "to-revoke");
  const me = await jsonOk(await getAuth(srv, "/v1/me", revoked));
  expect([(me.account as Json).id, (me.device as Json).id, (me.device as Json).current]).toEqual([
    accountId,
    revokedId,
    true,
  ]);
  const devices = await jsonOk(await getAuth(srv, "/v1/me/devices", revoked));
  expect((devices.items as Json[]).some((d) => d.id === revokedId)).toBe(true);

  // The control token proves a restart does not simply reject every session.
  const [control, controlId] = await enrollCli(srv, b, "control");
  await jsonOk(await getAuth(srv, "/v1/me", control));
  const gone = await srv.send(`/v1/me/devices/${revokedId}`, {
    method: "DELETE",
    headers: { "Hmu-Version": "1", authorization: `Bearer ${revoked}` },
  });
  expect(gone.status).toBe(204);
  await expectError(await getAuth(srv, "/v1/me", revoked), 401, "auth.invalid");
  srv.stop();

  srv = testServer(dir, clock);
  await expectError(await getAuth(srv, "/v1/me", revoked), 401, "auth.invalid");
  const again = await jsonOk(await getAuth(srv, "/v1/me", control));
  expect([(again.account as Json).id, (again.device as Json).id]).toEqual([accountId, controlId]);
  srv.stop();
});
