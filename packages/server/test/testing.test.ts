/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The test hmud of other packages: a device login over real HTTP, approved
// without a browser, gives a token that /v1/me takes.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { startTestHmud } from "../src/testing.ts";

const V1 = { "Hmu-Version": "1", "content-type": "application/json" };

test("a device login approved by the helper signs in over HTTP", async () => {
  const s = startTestHmud();
  try {
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const acc = s.createAccount("alex");
    const start = await fetch(`${s.url}/v1/auth/device`, {
      method: "POST",
      headers: V1,
      body: JSON.stringify({ client: "hmu/0.1.0", device_name: "laptop" }),
    });
    const v = (await start.json()) as {
      device_code: string;
      user_code: string;
      verification_url: string;
    };
    expect(v.verification_url.startsWith(`${s.url}/device?code=`)).toBe(true);
    s.approve(v.user_code.toLowerCase(), acc.id);
    const tok = await fetch(`${s.url}/v1/auth/device/token`, {
      method: "POST",
      headers: V1,
      body: JSON.stringify({ device_code: v.device_code }),
    });
    expect(tok.status).toBe(200);
    const { token } = (await tok.json()) as { token: string };
    const me = await fetch(`${s.url}/v1/me`, {
      headers: { ...V1, authorization: `Bearer ${token}` },
    });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { account: { username: string } }).account.username).toBe("alex");
  } finally {
    await s.stop();
  }
  expect(existsSync(s.dataDir)).toBe(false);
});

test("a denied code gives no token", async () => {
  const s = startTestHmud();
  try {
    const acc = s.createAccount("bob");
    const start = await fetch(`${s.url}/v1/auth/device`, {
      method: "POST",
      headers: V1,
      body: JSON.stringify({ client: "hmu/0.1.0", device_name: "laptop" }),
    });
    const v = (await start.json()) as { device_code: string; user_code: string };
    s.deny(v.user_code, acc.id);
    const tok = await fetch(`${s.url}/v1/auth/device/token`, {
      method: "POST",
      headers: V1,
      body: JSON.stringify({ device_code: v.device_code }),
    });
    expect(tok.status).toBe(403);
  } finally {
    await s.stop();
  }
});
