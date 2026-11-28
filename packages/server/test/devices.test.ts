/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `/v1/me`, the device list, revocation and the revoke of a never-used
// device (hitmeup-server tests/devices.rs). The setup page of `hmud init`
// comes with the pages.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { close } from "@hitmeup/store";
import { createAccount } from "@hitmeup/store/src/server/accounts.ts";
import { openServer } from "@hitmeup/store/src/server/index.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { init } from "../src/init.ts";
import {
  decide,
  expectError,
  getAuth,
  post,
  startLogin,
  type TestServer,
  tempDir,
  testServer,
} from "./support.ts";

/** A token through the whole device login, as `hmu login` does it. */
async function tokenByLogin(srv: TestServer, accountId: string): Promise<string> {
  const b = srv.browserLogin(accountId, "full");
  const [dc, uc] = await startLogin(srv);
  expect((await decide(srv, b, uc, "approve")).status).toBe(204);
  const r = await post(srv, "/v1/auth/device/token", { device_code: dc });
  expect(r.status).toBe(200);
  return ((await r.json()) as { token: string }).token;
}

const del = (srv: TestServer, path: string, token: string) =>
  srv.send(path, {
    method: "DELETE",
    headers: { "Hmu-Version": "1", authorization: `Bearer ${token}` },
  });

const json = async <T>(r: Promise<Response>) => (await (await r).json()) as T;

test("me and the devices list", async () => {
  const srv = testServer();
  const accountId = srv.createAccount("alex").id;
  const token = await tokenByLogin(srv, accountId);
  const v = await json<{
    account: { id: string };
    device: Record<string, unknown>;
    projects: unknown[];
  }>(getAuth(srv, "/v1/me", token));
  expect(v.account.id).toBe(accountId);
  expect(v.device.current).toBe(true);
  expect(typeof v.device.last_seen_at).toBe("string");
  expect(v.projects).toEqual([]);
  const { items } = await json<{ items: Record<string, unknown>[] }>(
    getAuth(srv, "/v1/me/devices", token),
  );
  // The test browser device plus the CLI device.
  expect(items.length).toBe(2);
  const current = items.filter((d) => d.current === true);
  expect(current.length).toBe(1);
  expect(current[0]?.kind).toBe("cli");
  expect(String(current[0]?.created_at).endsWith("Z")).toBe(true);
});

test("a revoke cuts off at once and survives a restart", async () => {
  const dir = tempDir();
  const srv = testServer(dir);
  const acc = srv.createAccount("alex");
  const token = srv.cliToken(acc.id);
  const token2 = await tokenByLogin(srv, acc.id);
  const me2 = await json<{ device: { id: string } }>(getAuth(srv, "/v1/me", token2));
  expect((await del(srv, `/v1/me/devices/${me2.device.id}`, token)).status).toBe(204);
  await expectError(await getAuth(srv, "/v1/me", token2), 401, "auth.invalid");
  expect((await getAuth(srv, "/v1/me", token)).status).toBe(200);
  await expectError(
    await del(srv, "/v1/me/devices/01JNOTAREALDEVICE000000000", token),
    404,
    "address.not_found",
  );
  srv.stop();
  const again = testServer(dir, srv.clock);
  await expectError(await getAuth(again, "/v1/me", token2), 401, "auth.invalid");
  expect((await getAuth(again, "/v1/me", token)).status).toBe(200);
});

test("other accounts' devices are not found", async () => {
  const srv = testServer();
  const alex = srv.cliToken(srv.createAccount("alex").id);
  const bob = srv.cliToken(srv.createAccount("bob").id);
  const v = await json<{ device: { id: string } }>(getAuth(srv, "/v1/me", bob));
  await expectError(
    await del(srv, `/v1/me/devices/${v.device.id}`, alex),
    404,
    "address.not_found",
  );
  expect((await getAuth(srv, "/v1/me", bob)).status).toBe(200);
});

test("a never-used device is revoked after ten minutes", async () => {
  const srv = testServer();
  const b = srv.browserLogin(srv.createAccount("alex").id, "full");
  const [dc, uc] = await startLogin(srv);
  await decide(srv, b, uc, "approve");
  const { token } = await json<{ token: string }>(
    post(srv, "/v1/auth/device/token", { device_code: dc }),
  );
  srv.clock.advance(10 * 60 * 1000);
  await expectError(await getAuth(srv, "/v1/me", token), 401, "auth.invalid");
  // A device used once in time stays valid later.
  const bob = srv.cliToken(srv.createAccount("bob").id);
  expect((await getAuth(srv, "/v1/me", bob)).status).toBe(200);
  srv.clock.advance(60 * 60 * 1000);
  expect((await getAuth(srv, "/v1/me", bob)).status).toBe(200);
});

test("init twice, and already done once there is an owner", () => {
  const config = { ...DEFAULT_CONFIG, egress_allow: [], data_dir: join(tempDir(), "data") };
  const first = init(config, 1_000);
  if (first.kind !== "setup_link") throw new Error(first.kind);
  expect(first.link.startsWith("http://localhost:8443/setup/")).toBe(true);
  expect(first.link.split("/").pop()?.length).toBe(43);
  // Without an owner, a second init makes a new link.
  expect(init(config, 2_000).kind).toBe("setup_link");
  const db = openServer(join(config.data_dir, "server.db"));
  createAccount(db, {
    id: "A",
    username: "alex",
    display_name: "alex",
    created_at: 3_000,
    disabled_at: null,
  });
  close(db);
  expect(init(config, 4_000)).toEqual({ kind: "already_done" });
});
