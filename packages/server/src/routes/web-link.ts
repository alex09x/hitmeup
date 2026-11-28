/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// From a signed-in app to the web board, with no second sign-in:
// - `POST /v1/auth/web-link` (a desktop's or a CLI's token): a link that
//   works once, for a minute, and opens `next` (a path under /app).
// - `GET /login/link?code=…`: the link. It starts a browser session
//   for the same account on a new browser device, as a passkey sign-in does,
//   and goes to `next`. A used, unknown or expired code goes to the sign-in
//   page instead.
// The codes are kept in memory, hashed: a restart forgets them, which only
// means asking for a new link.

import { ApiError } from "@hitmeup/proto";
import { insertBrowserSession } from "@hitmeup/store/src/server/browser-sessions.ts";
import { createDevice } from "@hitmeup/store/src/server/devices.ts";
import type { Context } from "hono";
import { z } from "zod";
import { caller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { newSession, userAgent, withCookies } from "../passkey/common.ts";
import { hash, newSecret } from "../secret.ts";
import { type AppState, now } from "../state.ts";

/** How long a link works (ms). */
export const LINK_TTL_MS = 60_000;

type Waiting = { account: string; next: string; until: number };

/** Each server's links on their way, by the hex of their code's hash. */
const links = new WeakMap<AppState, Map<string, Waiting>>();

const keyOf = (code: string) => Buffer.from(hash(code)).toString("hex");

/** `next` if it is a path of the web board, else the board's start. */
export function boardPath(next: unknown): string {
  if (typeof next !== "string") return "/app";
  // Only the board's own paths: never another origin (`//host`, `/\host`) or another page.
  const ok = (next === "/app" || next.startsWith("/app/")) && !/[\\\s]|\/\//.test(next);
  return ok ? next : "/app";
}

const LinkReq = z.object({ next: z.string().optional() });

/** `POST /v1/auth/web-link`: a one-time link to the web board for the caller's account. */
export async function issue(c: Context, st: AppState): Promise<Response> {
  const who = caller(c, st);
  // A browser has its own session already; only an app's token makes links.
  if (who.device.kind === "browser") throw ApiError.scopeForbidden();
  const body = await jsonBody(c, LinkReq);
  const t = now(st);
  const waiting = links.get(st) ?? new Map<string, Waiting>();
  links.set(st, waiting);
  for (const [k, w] of waiting) if (w.until <= t) waiting.delete(k);
  const code = newSecret();
  const next = boardPath(body.next);
  waiting.set(keyOf(code), { account: who.account.id, next, until: t + LINK_TTL_MS });
  const url = `${st.config.public_url}/login/link?code=${encodeURIComponent(code)}`;
  return c.json({ url, expires_in_s: LINK_TTL_MS / 1000 });
}

/** `GET /login/link`: the link itself; a browser session and the board, or the sign-in page. */
export function redeem(c: Context, st: AppState): Response {
  const code = c.req.query("code") ?? "";
  const waiting = links.get(st);
  const key = keyOf(code);
  const w = waiting?.get(key);
  // Used once, whatever comes of it.
  waiting?.delete(key);
  if (w === undefined || w.until <= now(st)) return c.redirect("/login?next=%2Fapp", 303);
  const fresh = newSession(st, w.account, "full", userAgent(c.req.raw.headers));
  createDevice(st.db, fresh.device);
  insertBrowserSession(st.db, fresh.session);
  return withCookies(c.redirect(w.next, 303), fresh.cookies);
}
