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

import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { boardPath as safePath } from "@hitmeup/server/src/routes/web-link.ts";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import { BUILT_IN } from "@hitmeup/server/src/web-version.ts";
import type { BoardLink, Res } from "../src/protocol.ts";
import {
  boardLinkOf,
  boardOrigin,
  onServer,
  sameEndpoint,
  takeBoard,
} from "../src/shell/board-url.ts";
import { boardPath } from "../src/ui/desk-board-link.ts";
import { bridgeOf, desktopOf } from "./server-support.ts";

const srv = startTestHmud();
afterAll(() => srv.stop());

beforeAll(() => {
  // The board's page is the server's built-in web files, as `bun run build` in
  // packages/web makes them. This file builds them itself: in a new checkout no
  // earlier test file has made them, and the board's page would be a 404.
  const r = Bun.spawnSync([process.execPath, "run", "build.ts", BUILT_IN], {
    cwd: join(import.meta.dir, "../../web"),
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`web build failed: ${r.stderr.toString()}`);
});

let n = 0;
async function linkOf(project: string) {
  n += 1;
  const d = await desktopOf(srv, `al${n}x${Date.now() % 100000}`, project);
  const { b, event } = bridgeOf(d.s, d.dir);
  b.handle({ c: "board", next: boardPath(project) });
  const r = await event((e) => (e.e === "board_link" ? (e.result as Res<BoardLink>) : undefined));
  b.close();
  if (!r.ok) throw new Error(r.why);
  return { url: r.value.url, link: r.value, d };
}
const linkFor = async (project: string) => (await linkOf(project)).url;

test("of two Boards asked in a row, only the newest is answered", async () => {
  n += 1;
  const d = await desktopOf(srv, `al${n}x${Date.now() % 100000}`, "twice");
  const { b, event, seen } = bridgeOf(d.s, d.dir);
  b.handle({ c: "board", next: boardPath("twice") });
  b.handle({ c: "board", next: boardPath("lab") });
  const r = await event((e) => (e.e === "board_link" ? (e.result as Res<BoardLink>) : undefined));
  if (!r.ok) throw new Error(r.why);
  // The answer for the earlier one, come late or not, never follows.
  await Bun.sleep(500);
  b.close();
  expect(seen.some((e) => e.e === "board_link")).toBe(false);
  const first = await fetch(r.value.url, { redirect: "manual", headers: APP });
  expect(first.headers.get("location")).toBe("/app/p/lab");
});

/** The app's board window opens a link with this header. */
const APP = { "hmu-board-link": "1" };

test("the link signs the app's board window in once and opens the project's board", async () => {
  const { url, link, d } = await linkOf("shop");
  // The link names the sign-in's own server: the board window opens only that one's.
  expect(link.server).toBe(d.s.server);
  expect(boardOrigin(link)).toBe(new URL(srv.url).origin);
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

test("the board window opens only a board link of the sign-in's server and stays on it", () => {
  const server = "http://localhost:8450";
  const at = (url: string, s = server) => boardOrigin({ url, server: s });
  expect(at("http://localhost:8450/login/link?code=x")).toBe("http://localhost:8450");
  expect(at("http://localhost:8450/app")).toBeUndefined();
  // A link without its code could not sign in.
  expect(at("http://localhost:8450/login/link")).toBeUndefined();
  expect(at("http://localhost:8450/login/link?code=")).toBeUndefined();
  expect(at("file:///login/link")).toBeUndefined();
  expect(at("not a url")).toBeUndefined();
  // A link of another server than the sign-in's: never opened, whatever its path.
  expect(at("https://evil.example/login/link?code=x")).toBeUndefined();
  expect(at("http://localhost:8451/login/link?code=x")).toBeUndefined();
  // The network process's answer is checked for its shape.
  expect(boardLinkOf({ url: "u", server: "s" })).toEqual({ url: "u", server: "s" });
  expect(boardLinkOf({ url: "u", server: "s", ca: "PEM" })?.ca).toBe("PEM");
  for (const bad of [
    "u",
    null,
    { url: 1, server: "s" },
    { url: "u" },
    { url: "u", server: "s", ca: 2 },
  ])
    expect(boardLinkOf(bad)).toBeUndefined();
  expect(onServer("http://localhost:8450/app/p/x", "http://localhost:8450")).toBe(true);
  expect(onServer("https://github.com/x", "http://localhost:8450")).toBe(false);
});

test("the shell opens the network process's link itself; the page never gets it", () => {
  const link = {
    url: "http://localhost:8450/login/link?code=secret",
    server: "http://localhost:8450",
  };
  const line = (result: unknown) =>
    JSON.stringify({ k: "desk", desk: 3, ev: { e: "board_link", result } });
  const opened: unknown[] = [];
  const open = (l: unknown) => {
    opened.push(l);
    return undefined;
  };
  const page = JSON.parse(takeBoard(line({ ok: true, value: link }), open));
  expect(opened).toEqual([link]);
  expect(page).toEqual({
    k: "desk",
    desk: 3,
    ev: { e: "board", result: { ok: true, value: null } },
  });
  expect(JSON.stringify(page)).not.toContain("secret");
  // Not opened: why, for the page, still without the link.
  const refused = takeBoard(
    line({ ok: true, value: link }),
    () => "The link is not for this sign-in's server.",
  );
  expect(JSON.parse(refused).ev.result).toEqual({
    ok: false,
    why: "The link is not for this sign-in's server.",
  });
  expect(refused).not.toContain("secret");
  // A window that cannot be made: said, without the error's own words.
  const threw = takeBoard(line({ ok: true, value: link }), () => {
    throw new Error(`boom ${link.url}`);
  });
  expect(JSON.parse(threw).ev).toEqual({
    e: "board",
    result: { ok: false, why: "The board window could not be made." },
  });
  expect(threw).not.toContain("secret");
  // An answer without a link is a failure; the network side's failure is said as it is.
  const empty = takeBoard(line({ ok: true, value: {} }), open);
  expect(JSON.parse(empty).ev.result.ok).toBe(false);
  expect(JSON.parse(takeBoard(line({ ok: false, why: "offline" }), open)).ev).toEqual({
    e: "board",
    result: { ok: false, why: "offline" },
  });
  // Never an address in it, whatever the server said.
  const said = takeBoard(line({ ok: false, why: `failed at ${link.url}` }), open);
  expect(said).not.toContain("secret");
  // Every other line passes as it is.
  const other = JSON.stringify({ k: "desk", desk: 3, ev: { e: "you" } });
  expect(takeBoard(other, open)).toBe(other);
  expect(takeBoard("not json", open)).toBe("not json");
  expect(opened.length).toBe(1);
});

test("a board session with its own CA reaches only the board's origin", () => {
  const o = "https://board.test:8450";
  expect(sameEndpoint("https://board.test:8450/app/p/x", o)).toBe(true);
  expect(sameEndpoint("wss://board.test:8450/v1/stream", o)).toBe(true);
  expect(sameEndpoint("data:text/html,x", o)).toBe(true);
  for (const off of [
    "file:///etc/passwd",
    "chrome://settings",
    "https://board.test:8451/app",
    "http://board.test:8450/app",
    "wss://board.test:9000/x",
    "https://evil.test:8450/app",
    "not a url",
  ])
    expect(sameEndpoint(off, o)).toBe(false);
  // The default port, spelled or not.
  expect(sameEndpoint("https://board.test/app", "https://board.test")).toBe(true);
  expect(sameEndpoint("wss://board.test:443/x", "https://board.test")).toBe(true);
});
