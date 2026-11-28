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
// - `GET /login/link?code=…`: from the app's own board window (it sends the
//   `Hmu-Board-Link` header, which no other site can make a browser send on a
//   navigation) the link starts a browser session for the same account on a
//   new browser device, as a passkey sign-in does, and goes to `next`. From
//   anywhere else it only shows "Open the board as NAME?", whose button posts
//   the code back (`POST /login/link`, same origin only): a page of another
//   site cannot sign a browser in to someone else's account.
// A link is checked again when used: the device that asked for it must still
// be signed in. HEAD uses nothing up. The codes are kept in memory, hashed: a
// restart forgets them, which only means asking for a new link.

import { ApiError } from "@hitmeup/proto";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { insertBrowserSession } from "@hitmeup/store/src/server/browser-sessions.ts";
import { createDevice, listDevices } from "@hitmeup/store/src/server/devices.ts";
import type { Context } from "hono";
import { z } from "zod";
import { caller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { newSession, userAgent, withCookies } from "../passkey/common.ts";
import { hash, newSecret } from "../secret.ts";
import { type AppState, now } from "../state.ts";

/** How long a link works (ms). */
export const LINK_TTL_MS = 60_000;
/** The most links on their way: per account, and for the whole server. */
export const LINKS_PER_ACCOUNT = 10;
export const LINKS_PER_SERVER = 1000;
/** The header the app's board window sends with the link. */
export const BOARD_HEADER = "hmu-board-link";

type Waiting = { account: string; device: string; next: string; until: number };

/** Each server's links on their way, by the hex of their code's hash. */
const links = new WeakMap<AppState, Map<string, Waiting>>();

const keyOf = (code: string) => Buffer.from(hash(code)).toString("hex");

/** The answers that carry or follow a link: never kept, never named to the next page. */
const PRIVATE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

/** `next` as a path of the web board, normalized; anything else is the board's start. */
export function boardPath(next: unknown): string {
  if (typeof next !== "string" || !next.startsWith("/") || /[\\\s]/.test(next)) return "/app";
  let u: URL;
  try {
    u = new URL(next, "http://board.invalid");
  } catch {
    return "/app";
  }
  // Only the board's own paths, after `.` and `..` are resolved: never another origin or page.
  if (u.origin !== "http://board.invalid" || u.search !== "" || u.hash !== "") return "/app";
  const p = u.pathname;
  return (p === "/app" || p.startsWith("/app/")) && !p.includes("//") ? p : "/app";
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
  const mine = [...waiting.values()].filter((w) => w.account === who.account.id).length;
  if (mine >= LINKS_PER_ACCOUNT || waiting.size >= LINKS_PER_SERVER)
    throw ApiError.rateLimited(Math.ceil(LINK_TTL_MS / 1000));
  const code = newSecret();
  waiting.set(keyOf(code), {
    account: who.account.id,
    device: who.device.id,
    next: boardPath(body.next),
    until: t + LINK_TTL_MS,
  });
  const url = `${st.config.public_url}/login/link?code=${encodeURIComponent(code)}`;
  return c.json({ url, expires_in_s: LINK_TTL_MS / 1000 });
}

/** The link of `code` if it still works and the device that asked for it is still signed in. */
function usable(st: AppState, code: string): Waiting | undefined {
  const w = links.get(st)?.get(keyOf(code));
  if (w === undefined || w.until <= now(st)) return undefined;
  const account = accountById(st.db, w.account);
  if (account === null || account.disabled_at !== null) return undefined;
  const device = listDevices(st.db, w.account).find((d) => d.id === w.device);
  return device === undefined || device.revoked_at !== null ? undefined : w;
}

const toSignIn = (c: Context) =>
  new Response(null, { status: 303, headers: { location: "/login?next=%2Fapp", ...PRIVATE } });

/** Use the link of `code` (once, whatever comes of it): a browser session and the board. */
function signIn(c: Context, st: AppState, code: string): Response {
  const w = usable(st, code);
  links.get(st)?.delete(keyOf(code));
  if (w === undefined) return toSignIn(c);
  const fresh = newSession(st, w.account, "full", userAgent(c.req.raw.headers));
  createDevice(st.db, fresh.device);
  insertBrowserSession(st.db, fresh.session);
  const res = new Response(null, { status: 303, headers: { location: w.next, ...PRIVATE } });
  return withCookies(res, fresh.cookies);
}

const html = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** `GET /login/link`: the app's board window signs in at once; any other opener is asked first. */
export function redeem(c: Context, st: AppState): Response {
  const code = c.req.query("code") ?? "";
  // A probe (HEAD) uses nothing up.
  if (c.req.method === "HEAD") return new Response(null, { status: 204, headers: PRIVATE });
  if (c.req.header(BOARD_HEADER) === "1") return signIn(c, st, code);
  const w = usable(st, code);
  if (w === undefined) return toSignIn(c);
  const name = accountById(st.db, w.account)?.username ?? "";
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>hitmeup</title>
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem">
<h1 style="font-size:1.3rem">Open the board as ${html(name)}?</h1>
<p>This link signs this browser in to hitmeup as <strong>${html(name)}</strong>. Continue only if you asked for it in your hitmeup app.</p>
<form method="post" action="/login/link"><input type="hidden" name="code" value="${html(code)}">
<button type="submit">Open the board</button></form></body></html>`;
  return new Response(page, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      ...PRIVATE,
      // Never inside another site's frame, which could hide or disguise its button (clickjacking).
      "content-security-policy": "frame-ancestors 'none'",
      "x-frame-options": "DENY",
    },
  });
}

/** `POST /login/link`: the confirm page's button; only from this server's own page. */
export async function confirm(c: Context, st: AppState): Promise<Response> {
  const own = new URL(st.config.public_url).origin;
  const origin = c.req.header("origin");
  const site = c.req.header("sec-fetch-site");
  if (origin !== own && site !== "same-origin") throw ApiError.scopeForbidden();
  const form = await c.req.parseBody();
  const code = typeof form.code === "string" ? form.code : "";
  return signIn(c, st, code);
}
