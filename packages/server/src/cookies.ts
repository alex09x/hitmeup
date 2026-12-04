/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `Set-Cookie` values and cookie lookup (hitmeup-server cookies.rs).

import {
  type Config,
  ceremonyCookieName,
  csrfCookieName,
  isHttps,
  sessionCookieName,
} from "./config.ts";

/** A browser session ends a week after its last use: session-renew.ts moves its end while it is used. */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Recovery-scope sessions last 15 minutes: enough to register a passkey. */
export const RECOVERY_TTL_MS = 15 * 60 * 1000;
/** Path of the ceremony cookie: every `…/begin` and `…/finish` is under it. */
const CEREMONY_PATH = "/v1";
/** WebAuthn ceremonies must finish within 5 minutes. */
export const CEREMONY_TTL_MS = 5 * 60 * 1000;

/** Value of cookie `name` in a `Cookie` header, if present. */
export function cookieValue(header: string, name: string): string | null {
  for (const pair of header.split(";")) {
    const t = pair.trim();
    const eq = t.indexOf("=");
    if (eq >= 0 && t.slice(0, eq) === name) return t.slice(eq + 1);
  }
  return null;
}

/** Value of cookie `name` in the request's `Cookie` header (an empty value is none). */
export function getCookie(headers: Headers, name: string): string | null {
  // Fetch joins several `Cookie` headers with ", ", so each part is looked at.
  const all = headers.get("cookie");
  if (all === null) return null;
  for (const h of all.split(", ")) {
    const v = cookieValue(h, name);
    if (v !== null) return v === "" ? null : v;
  }
  return null;
}

function build(
  c: Config,
  name: string,
  value: string,
  path: string,
  maxAgeS: number,
  httpOnly: boolean,
): string {
  let s = `${name}=${value}; Path=${path}; SameSite=Strict; Max-Age=${maxAgeS}`;
  if (httpOnly) s += "; HttpOnly";
  if (isHttps(c)) s += "; Secure";
  return s;
}

const seconds = (ms: number) => Math.trunc(ms / 1000);

/** The session cookie (HttpOnly), living `ttlMs`. */
export const sessionCookie = (c: Config, token: string, ttlMs: number) =>
  build(c, sessionCookieName(c), token, "/", seconds(ttlMs), true);

/** The CSRF cookie (readable by the page script), living `ttlMs`. */
export const csrfCookie = (c: Config, token: string, ttlMs: number) =>
  build(c, csrfCookieName(c), token, "/", seconds(ttlMs), false);

/** The ceremony nonce cookie (HttpOnly, only sent to `/v1`). */
export const ceremonyCookie = (c: Config, nonce: string) =>
  build(c, ceremonyCookieName(c), nonce, CEREMONY_PATH, seconds(CEREMONY_TTL_MS), true);

/** Cookie that ends the ceremony. */
export const clearCeremony = (c: Config) =>
  build(c, ceremonyCookieName(c), "", CEREMONY_PATH, 0, true);

/** Cookies that end the browser session and any ceremony. */
export const clearAll = (c: Config): [string, string, string] => [
  build(c, sessionCookieName(c), "", "/", 0, true),
  build(c, csrfCookieName(c), "", "/", 0, false),
  clearCeremony(c),
];
