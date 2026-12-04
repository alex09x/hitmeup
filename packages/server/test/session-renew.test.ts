/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A browser session lasts while it is used: a request moves its end and its
// cookies a week on, at most once an hour; a week with no request ends it.

import { describe, expect, test } from "bun:test";
import { resolveBrowserSession, type Scope } from "@hitmeup/store/src/server/browser-sessions.ts";
import { Hono } from "hono";
import { SESSION_TTL_MS } from "../src/cookies.ts";
import { hash } from "../src/secret.ts";
import { RENEW_EVERY_MS, renewSession } from "../src/session-renew.ts";
import { type TestServer, testServer } from "./support.ts";

const WEEK_S = 7 * 24 * 60 * 60;

/** A browser with a session of a new account (24 hours long, as the helper makes it) and both cookies. */
function browser(srv: TestServer, scope: Scope = "full") {
  const b = srv.browserLogin(srv.createAccount("alice").id, scope);
  const token = b.cookie.slice("hmu_session=".length);
  return { ...b, token, cookies: `${b.cookie}; hmu_csrf=${b.csrf}` };
}
type Browser = ReturnType<typeof browser>;

/** `GET /v1/projects` as the page asks: both cookies and the CSRF header. */
const ask = (srv: TestServer, b: Browser) =>
  srv.send("/v1/projects", {
    headers: { "Hmu-Version": "1", cookie: b.cookies, "hmu-csrf": b.csrf },
  });

/** When the session ends; undefined when it is no more. */
const end = (srv: TestServer, b: Browser) =>
  resolveBrowserSession(srv.db, hash(b.token), srv.clock.nowMs())?.expires_at;

describe("the renewal of a browser session", () => {
  test("a request moves the end a week on and sends both cookies again", async () => {
    const srv = testServer();
    const b = browser(srv);
    const r = await ask(srv, b);
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()).toEqual([
      `hmu_session=${b.token}; Path=/; SameSite=Strict; Max-Age=${WEEK_S}; HttpOnly`,
      `hmu_csrf=${b.csrf}; Path=/; SameSite=Strict; Max-Age=${WEEK_S}`,
    ]);
    expect(end(srv, b)).toBe(srv.clock.nowMs() + SESSION_TTL_MS);
  });

  test("the end moves at most once an hour", async () => {
    const srv = testServer();
    const b = browser(srv);
    await ask(srv, b);
    const moved = end(srv, b);
    srv.clock.advance(RENEW_EVERY_MS - 1);
    const quiet = await ask(srv, b);
    expect([quiet.status, quiet.headers.getSetCookie(), end(srv, b)]).toEqual([200, [], moved]);
    srv.clock.advance(1);
    expect((await ask(srv, b)).headers.getSetCookie().length).toBe(2);
    expect(end(srv, b)).toBe(srv.clock.nowMs() + SESSION_TTL_MS);
  });

  test("a session used within the week goes on; a week with no request ends it", async () => {
    const srv = testServer();
    const b = browser(srv);
    await ask(srv, b);
    for (const _ of [1, 2, 3]) {
      srv.clock.advance(SESSION_TTL_MS - 1);
      expect((await ask(srv, b)).status).toBe(200);
    }
    srv.clock.advance(SESSION_TTL_MS);
    const late = await ask(srv, b);
    expect([late.status, late.headers.getSetCookie(), end(srv, b)]).toEqual([401, [], undefined]);
  });

  test("a recovery session keeps its end", async () => {
    const srv = testServer();
    const b = browser(srv, "recovery");
    const before = end(srv, b);
    const r = await srv.send("/healthz", { headers: { cookie: b.cookies } });
    expect([r.status, r.headers.getSetCookie(), end(srv, b)]).toEqual([200, [], before]);
  });

  test("nothing moves without the session's own CSRF cookie, or on a WebSocket upgrade", async () => {
    const srv = testServer();
    const b = browser(srv);
    const before = end(srv, b);
    const requests: Record<string, string>[] = [
      { cookie: b.cookie },
      { cookie: `${b.cookie}; hmu_csrf=wrong` },
      { cookie: b.cookies, upgrade: "websocket" },
    ];
    for (const headers of requests) {
      const r = await srv.send("/healthz", { headers });
      expect([r.status, r.headers.getSetCookie(), end(srv, b)]).toEqual([200, [], before]);
    }
  });

  test("a sign-out ends the session: its cookies are cleared, not sent again", async () => {
    const srv = testServer();
    const b = browser(srv);
    const r = await srv.send("/v1/auth/logout", {
      method: "POST",
      headers: { "Hmu-Version": "1", cookie: b.cookies, "hmu-csrf": b.csrf },
    });
    expect(r.status).toBe(204);
    expect(r.headers.getSetCookie().filter((c) => c.startsWith("hmu_session="))).toEqual([
      "hmu_session=; Path=/; SameSite=Strict; Max-Age=0; HttpOnly",
    ]);
    expect(end(srv, b)).toBeUndefined();
  });

  test("an answer that gives a session of its own is left as it is", async () => {
    const srv = testServer();
    const b = browser(srv);
    const before = end(srv, b);
    // A sign-in by a browser that still holds a live session: the new cookie must be the last word.
    const app = new Hono();
    app.use(async (c, next) => {
      await next();
      renewSession(c, srv.state);
    });
    app.get("/sign-in", (c) => {
      c.header("set-cookie", "hmu_session=new; Path=/");
      return c.body(null, 204);
    });
    const r = await app.request("/sign-in", { headers: { cookie: b.cookies } });
    expect([r.headers.getSetCookie(), end(srv, b)]).toEqual([["hmu_session=new; Path=/"], before]);
  });
});
