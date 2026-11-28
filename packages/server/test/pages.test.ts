/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The browser pages (hitmeup-server routes/pages.rs and device_page.rs, and
// the page parts of tests/device_code.rs and tests/devices.rs).

import { expect, test } from "bun:test";
import { safeNext } from "../src/routes/pages.ts";
import { post, testServer } from "./support.ts";

test("next stays on this origin", () => {
  expect(safeNext("/device?code=ABCD-EFGH")).toBe("/device?code=ABCD-EFGH");
  for (const bad of [
    "//evil.example",
    "/\\evil.example",
    "/%5Cevil.example",
    "/%2F%2Fevil.example",
    "%2F%2Fevil.example",
    "https://evil.example",
    "javascript:alert(1)",
    "/ok\nLocation: x",
    "/%09/evil.example",
  ]) {
    expect([bad, safeNext(bad)]).toEqual([bad, "/"]);
  }
  expect(safeNext(null)).toBe("/");
});

test("the approval page names the desktop app and the code", async () => {
  const srv = testServer();
  const b = srv.browserLogin(srv.createAccount("alex").id, "full");
  const r = await post(srv, "/v1/auth/device", {
    client: "hmu-desktop/0.1.0",
    device_name: "mac",
    kind: "desktop",
  });
  const { user_code: uc } = (await r.json()) as { user_code: string };
  const html = await (
    await srv.send(`/device?code=${uc}`, { headers: { cookie: b.cookie } })
  ).text();
  expect(html.includes("The desktop app asks") && html.includes("<dd>Desktop app</dd>")).toBe(true);
  expect(html).toContain(`data-code="${uc}"`);
  // Unknown: 404 with the lookup form; no session: to the sign-in, coming back here.
  const unknown = await srv.send("/device?code=ZZZZ-ZZZZ", { headers: { cookie: b.cookie } });
  expect([unknown.status, (await unknown.text()).includes('action="/device"')]).toEqual([
    404,
    true,
  ]);
  const away = await srv.send(`/device?code=${uc}`);
  expect([away.status, away.headers.get("location")]).toEqual([
    303,
    `/login?next=%2Fdevice%3Fcode%3D${uc}`,
  ]);
});

test("the setup page is open until there is an owner", async () => {
  const srv = testServer();
  const open = await srv.send("/setup/tok");
  expect(open.status).toBe(200);
  expect(open.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(await open.text()).toContain('data-token="tok"');
  srv.createAccount("alex");
  expect((await srv.send("/setup/tok")).status).toBe(409);
});

test("home, sign-in, recovery and the page script", async () => {
  const srv = testServer();
  expect((await srv.send("/")).headers.get("location")).toBe("/login");
  const acc = srv.createAccount("alex");
  const full = srv.browserLogin(acc.id, "full");
  expect(await (await srv.send("/", { headers: { cookie: full.cookie } })).text()).toContain(
    "Signed in as <b>alex</b>",
  );
  expect(
    (await srv.send("/recover", { headers: { cookie: full.cookie } })).headers.get("location"),
  ).toBe("/");
  const rec = srv.browserLogin(acc.id, "recovery");
  expect(await (await srv.send("/recover", { headers: { cookie: rec.cookie } })).text()).toContain(
    'data-step="register"',
  );
  expect(await (await srv.send("/login?next=//evil")).text()).toContain('data-next="/"');
  const js = await srv.send("/assets/auth.js");
  expect([js.status, js.headers.get("content-type")]).toEqual([
    200,
    "text/javascript; charset=utf-8",
  ]);
  expect(await js.text()).toContain("const pages = {");
  // An invite names the signed-in person.
  expect(
    await (await srv.send("/invite/abc", { headers: { cookie: full.cookie } })).text(),
  ).toContain("Join as alex");
});
