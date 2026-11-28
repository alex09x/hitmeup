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

async function linkFor(project: string): Promise<string> {
  const d = await desktopOf(srv, `al${Date.now() % 100000}`, project);
  const { b, event } = bridgeOf(d.s, d.dir);
  b.handle({ c: "board", next: boardPath(project) });
  const r = await event((e) => (e.e === "board" ? (e.result as Res<string>) : undefined));
  b.close();
  if (!r.ok) throw new Error(r.why);
  return r.value;
}

test("the link signs in to the web board once and opens the project's board", async () => {
  const url = await linkFor("shop");
  expect(boardOrigin(url)).toBe(new URL(srv.url).origin);
  const first = await fetch(url, { redirect: "manual" });
  expect(first.status).toBe(303);
  expect(first.headers.get("location")).toBe("/app/p/shop");
  const cookies = first.headers.getSetCookie().map((c) => c.split(";")[0]);
  expect(cookies.length).toBeGreaterThan(0);
  // The session works: the board's page is served, not the sign-in.
  const app = await fetch(`${srv.url}/app/p/shop`, {
    redirect: "manual",
    headers: { cookie: cookies.join("; ") },
  });
  expect(app.status).toBe(200);
  // Used once: the same link now goes to the sign-in page, with no session.
  const again = await fetch(url, { redirect: "manual" });
  expect(again.status).toBe(303);
  expect(again.headers.get("location")).toStartWith("/login");
  expect(again.headers.getSetCookie()).toEqual([]);
});

test("an unknown code goes to the sign-in page", async () => {
  const r = await fetch(`${srv.url}/login/link?code=nope`, { redirect: "manual" });
  expect(r.status).toBe(303);
  expect(r.headers.get("location")).toStartWith("/login");
});

test("a link opens only paths of the board", () => {
  expect(safePath("/app/p/shop")).toBe("/app/p/shop");
  expect(safePath("/app")).toBe("/app");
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
