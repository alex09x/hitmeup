/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The device approval and sign-in pages (hitmeup-server
// tests/recovery_pages.rs, the cases not covered elsewhere): the approval
// page shows the pending request, escaped; the sign-in page keeps `next`
// on this origin.

import { expect, test } from "bun:test";
import { post, testServer } from "./support.ts";

type Json = Record<string, unknown>;

test("the approval page shows the pending request", async () => {
  const srv = testServer();
  const alex = srv.createAccount("alex");
  const b = srv.browserLogin(alex.id, "full");
  const start = async (client: string, name: string) =>
    (await (await post(srv, "/v1/auth/device", { client, device_name: name })).json()) as Json;
  const one = await start("hmu/0.1.0", "laptop");
  const two = await start("evil<script>", "build-box");
  const page = (code: string) =>
    srv.send(`/device?code=${code}`, { headers: { cookie: b.cookie } });
  const r = await page(String(one.user_code).toLowerCase());
  expect(r.status).toBe(200);
  let html = await r.text();
  for (const part of [
    "laptop",
    "hmu/0.1.0",
    "<b>alex</b>",
    "<dd>Command line</dd>",
    "the terminal shows",
  ]) {
    expect(html).toContain(part);
  }
  expect(html).not.toContain("build-box");
  html = await (await page(String(two.user_code))).text();
  expect(html).toContain("build-box");
  expect(html).toContain("evil&lt;script&gt;");
  expect(html).not.toContain("evil<script>");
  const unknown = await page("ZZZZ-ZZZZ");
  expect(unknown.status).toBe(404);
  expect(await unknown.text()).toContain("unknown, expired or already used");
  srv.clock.advance(601_000);
  expect((await page(String(one.user_code))).status).toBe(404);
  html = await (await srv.send("/device", { headers: { cookie: b.cookie } })).text();
  expect(html).toContain('name="code"');
  expect(html).toContain('method="get"');
  srv.stop();
});

test("the sign-in page keeps next on this origin", async () => {
  const srv = testServer();
  srv.createAccount("alex");
  const r = await srv.send("/device?code=abcd-efgh");
  expect(r.status).toBe(303);
  expect(r.headers.get("location")).toBe("/login?next=%2Fdevice%3Fcode%3DABCD-EFGH");
  const login = await srv.send("/login?next=%2Fdevice%3Fcode%3DABCD-EFGH");
  expect(login.headers.get("content-security-policy") ?? "").toContain("script-src 'self'");
  expect(await login.text()).toContain('data-next="/device?code=ABCD-EFGH"');
  for (const evil of [
    "%2F%5Cexample.com",
    "%2F%2Fexample.com",
    "%2F%255Cexample.com",
    "https%3A%2F%2Fexample.com",
  ]) {
    const html = await (await srv.send(`/login?next=${evil}`)).text();
    expect([evil, html.includes('data-next="/"')]).toEqual([evil, true]);
  }
  const js = await srv.send("/assets/auth.js");
  expect((js.headers.get("content-type") ?? "").startsWith("text/javascript")).toBe(true);
  srv.stop();
});
