/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The sidebar's Board against a real server: the network side asks for a
// one-time link with the desktop's sign-in; the link starts a web session and
// opens the project's board, once; the board window only opens such links and
// stays on their server.

import { afterAll, expect, test } from "bun:test";
import { boardPath as safePath } from "@hitmeup/server/src/routes/web-link.ts";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { Res } from "../src/protocol.ts";
import { boardOrigin, onServer } from "../src/shell/board-url.ts";
import { boardPath } from "../src/ui/desk-board-link.ts";
import { bridgeOf, desktopOf } from "./server-support.ts";

const srv = startTestHmud();
afterAll(() => srv.stop());

let n = 0;
async function linkOf(project: string) {
  n += 1;
  const d = await desktopOf(srv, `al${n}x${Date.now() % 100000}`, project);
  const { b, event } = bridgeOf(d.s, d.dir);
  b.handle({ c: "board", next: boardPath(project) });
  const r = await event((e) => (e.e === "board" ? (e.result as Res<string>) : undefined));
  b.close();
  if (!r.ok) throw new Error(r.why);
  return { url: r.value, d };
}
const linkFor = async (project: string) => (await linkOf(project)).url;

/** The app's board window opens a link with this header. */
const APP = { "hmu-board-link": "1" };

test("the link signs the app's board window in once and opens the project's board", async () => {
  const url = await linkFor("shop");
  expect(boardOrigin(url)).toBe(new URL(srv.url).origin);
  const first = await fetch(url, { redirect: "manual", headers: APP });
  expect(first.status).toBe(303);
  expect(first.headers.get("location")).toBe("/app/p/shop");
  // A sign-in credential in the URL: never cached, never named to the next page.
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(first.headers.get("referrer-policy")).toBe("no-referrer");
  const cookies = first.headers.getSetCookie().map((c) => c.split(";")[0]);
  expect(cookies.length).toBeGreaterThan(0);
  // The session works: the board's page is served, not the sign-in.
  const app = await fetch(`${srv.url}/app/p/shop`, {
    redirect: "manual",
    headers: { cookie: cookies.join("; ") },
  });
  expect(app.status).toBe(200);
  // Used once: the same link now goes to the sign-in page, with no session.
  const again = await fetch(url, { redirect: "manual", headers: APP });
  expect(again.status).toBe(303);
  expect(again.headers.get("location")).toStartWith("/login");
  expect(again.headers.getSetCookie()).toEqual([]);
});

test("opened anywhere else, the link only asks; the button works from the server's own page", async () => {
  const url = await linkFor("desk2");
  // A probe uses nothing up, and a plain open shows a question, with no session.
  expect((await fetch(url, { method: "HEAD", redirect: "manual" })).status).toBe(204);
  const ask = await fetch(url, { redirect: "manual" });
  expect(ask.status).toBe(200);
  expect(ask.headers.getSetCookie()).toEqual([]);
  expect(ask.headers.get("cache-control")).toBe("no-store");
  // Never inside another site's frame (clickjacking its button).
  expect(ask.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  expect(ask.headers.get("x-frame-options")).toBe("DENY");
  const page = await ask.text();
  expect(page).toContain("Open the board as ");
  const code = new URL(url).searchParams.get("code") ?? "";
  const post = (origin: string) =>
    fetch(`${srv.url}/login/link`, {
      method: "POST",
      redirect: "manual",
      headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }).toString(),
    });
  // Another site's page cannot press it (login CSRF), and that does not use the link up.
  expect((await post("https://evil.example")).status).toBe(403);
  const own = await post(new URL(srv.url).origin);
  expect(own.status).toBe(303);
  expect(own.headers.get("location")).toBe("/app/p/desk2");
  expect(own.headers.getSetCookie().length).toBeGreaterThan(0);
});

test("a link of a device signed out since does not sign in", async () => {
  const { url, d } = await linkOf("desk3");
  const out = await fetch(`${srv.url}/v1/me/devices/${d.s.device_id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${d.s.token}`, "hmu-version": "1" },
  });
  expect(out.ok).toBe(true);
  const r = await fetch(url, { redirect: "manual", headers: APP });
  expect(r.status).toBe(303);
  expect(r.headers.get("location")).toStartWith("/login");
  expect(r.headers.getSetCookie()).toEqual([]);
});

test("an unknown code goes to the sign-in page", async () => {
  const r = await fetch(`${srv.url}/login/link?code=nope`, { redirect: "manual" });
  expect(r.status).toBe(303);
  expect(r.headers.get("location")).toStartWith("/login");
});

test("a link opens only paths of the board", () => {
  expect(safePath("/app/p/shop")).toBe("/app/p/shop");
  expect(safePath("/app")).toBe("/app");
  // Dot segments are resolved before the check.
  expect(safePath("/app/./p/x")).toBe("/app/p/x");
  expect(safePath("/app/p/../../login")).toBe("/app");
  expect(safePath("/app/%2e%2e/login")).toBe("/app");
  expect(safePath("/app?x=1")).toBe("/app");
  for (const bad of [
    "//evil.example/app",
    "/app//evil",
    "https://evil.example",
    "/login",
    "/app\\x",
    3,
  ])
    expect(safePath(bad)).toBe("/app");
  expect(boardPath("my shop")).toBe("/app/p/my%20shop");
});

test("the board window opens only a board link and stays on its server", () => {
  expect(boardOrigin("http://localhost:8450/login/link?code=x")).toBe("http://localhost:8450");
  expect(boardOrigin("http://localhost:8450/app")).toBeUndefined();
  expect(boardOrigin("file:///login/link")).toBeUndefined();
  expect(boardOrigin("not a url")).toBeUndefined();
  expect(onServer("http://localhost:8450/app/p/x", "http://localhost:8450")).toBe(true);
  expect(onServer("https://github.com/x", "http://localhost:8450")).toBe(false);
});
