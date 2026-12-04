/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A browser session lasts while it is used. A request that carries the
// session moves its end, and the end of its two cookies, to a week from now;
// a week with no request ends it. A recovery session keeps its 15 minutes.

import {
  extendBrowserSession,
  resolveBrowserSession,
} from "@hitmeup/store/src/server/browser-sessions.ts";
import type { Context } from "hono";
import { csrfCookieName, sessionCookieName } from "./config.ts";
import { csrfCookie, getCookie, SESSION_TTL_MS, sessionCookie } from "./cookies.ts";
import { hash, hashEq } from "./secret.ts";
import { type AppState, now } from "./state.ts";

/** The end of a session moves at most this often: one write an hour, not one a request. */
export const RENEW_EVERY_MS = 60 * 60 * 1000;

/**
 * Call when the answer to request `c` is made. When the request carried a
 * live full session with its own CSRF cookie, and the end of the session was
 * not moved in the last hour, the end moves to `SESSION_TTL_MS` from now and
 * the answer sends both cookies again with that life.
 *
 * The cookie values are the request's own: the session row matched their
 * hashes, so they are the secrets this server made.
 */
export function renewSession(c: Context, st: AppState): void {
  const headers = c.req.raw.headers;
  // Bun answers a WebSocket upgrade itself: no cookie of this answer reaches the browser.
  if (headers.has("upgrade")) return;
  const name = sessionCookieName(st.config);
  const token = getCookie(headers, name);
  const csrf = getCookie(headers, csrfCookieName(st.config));
  if (token === null || csrf === null) return;
  // The answer gives a session of its own (a sign-in) or ends this one (a sign-out).
  if (c.res.headers.getSetCookie().some((s) => s.startsWith(`${name}=`))) return;
  const t = now(st);
  const session = resolveBrowserSession(st.db, hash(token), t);
  if (session === null || session.scope !== "full") return;
  if (!hashEq(hash(csrf), session.csrf_hash)) return;
  if (session.expires_at - t > SESSION_TTL_MS - RENEW_EVERY_MS) return;
  if (!extendBrowserSession(st.db, session.session_hash, t, t + SESSION_TTL_MS)) return;
  c.header("set-cookie", sessionCookie(st.config, token, SESSION_TTL_MS), { append: true });
  c.header("set-cookie", csrfCookie(st.config, csrf, SESSION_TTL_MS), { append: true });
}
