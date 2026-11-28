/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Request authentication (hitmeup-server auth/mod.rs, auth/browser.rs and
// auth/account.rs): the protocol version gate, bearer tokens of a device,
// and browser sessions with their CSRF header. A browser session is for
// state-changing endpoints only together with a valid `Hmu-CSRF`.

import { ApiError } from "@hitmeup/proto";
import type { Hash } from "@hitmeup/store";
import { type Account, accountById } from "@hitmeup/store/src/server/accounts.ts";
import {
  type BrowserSession,
  resolveBrowserSession,
} from "@hitmeup/store/src/server/browser-sessions.ts";
import {
  type Device,
  listDevices,
  revokeDevice,
  touchDevice,
} from "@hitmeup/store/src/server/devices.ts";
import { resolveAccountToken } from "@hitmeup/store/src/server/tokens.ts";
import type { Context } from "hono";
import { sessionCookieName } from "./config.ts";
import { getCookie } from "./cookies.ts";
import { hash, hashEq } from "./secret.ts";
import { type AppState, now } from "./state.ts";

/** Header that carries the protocol version. */
export const VERSION_HEADER = "hmu-version";
/** The only protocol version this server speaks. */
export const PROTOCOL_VERSION = "1";
/** A device that got a token but never used it is revoked after this long. */
export const UNUSED_DEVICE_MS = 10 * 60 * 1000;
/** `last_seen_at` is written at most this often per device. */
const TOUCH_EVERY_MS = 60 * 1000;
/** Header that carries the CSRF token of the browser session. */
export const CSRF_HEADER = "hmu-csrf";

/** Whether the request names the protocol version this server speaks. */
export const speaksVersion = (headers: Headers) =>
  headers.get(VERSION_HEADER)?.trim() === PROTOCOL_VERSION;

export const versionRefused = () =>
  new ApiError("protocol.version", "The request has no supported Hmu-Version header.").withHint(
    "Send the header `Hmu-Version: 1`, or upgrade the client.",
  );

/** The caller behind a valid bearer token: the account and the device the token was issued to. */
export interface Caller {
  account: Account;
  device: Device;
}

/** The bearer token of `Authorization`; `auth.required` without the header, `auth.invalid` for another form. */
export function bearer(headers: Headers): string {
  const raw = headers.get("authorization");
  if (raw === null) throw ApiError.authRequired();
  const token = raw.startsWith("Bearer ") ? raw.slice("Bearer ".length).trim() : "";
  if (token === "") throw ApiError.authInvalid();
  return token;
}

/** Token → caller, applying the lazy revoke of an unused device and the `last_seen_at` touch. */
export function resolveCaller(st: AppState, tokenHash: Hash): Caller {
  const t = now(st);
  const found = resolveAccountToken(st.db, tokenHash);
  if (found === null) throw ApiError.authInvalid();
  const device = listDevices(st.db, found.account_id).find((d) => d.id === found.device_id);
  if (device === undefined) throw ApiError.authInvalid();
  if (device.last_seen_at === null && t - device.created_at >= UNUSED_DEVICE_MS) {
    revokeDevice(st.db, device.id, t);
    throw ApiError.authInvalid();
  }
  const account = accountById(st.db, found.account_id);
  if (account === null) throw ApiError.authInvalid();
  if (device.last_seen_at === null || t - device.last_seen_at >= TOUCH_EVERY_MS) {
    touchDevice(st.db, device.id, t);
    return { account, device: { ...device, last_seen_at: t } };
  }
  return { account, device };
}

/** The bearer caller of request `c`. */
export const caller = (c: Context, st: AppState): Caller =>
  resolveCaller(st, hash(bearer(c.req.raw.headers)));

/** The session behind the cookie, without a CSRF check (GET pages only). */
export function pageSession(headers: Headers, st: AppState): BrowserSession | null {
  const token = getCookie(headers, sessionCookieName(st.config));
  if (token === null) return null;
  try {
    return resolveBrowserSession(st.db, hash(token), now(st));
  } catch {
    return null;
  }
}

/** A browser session of any scope that passed the CSRF check. */
export function anyBrowserCaller(headers: Headers, st: AppState): BrowserSession {
  const token = getCookie(headers, sessionCookieName(st.config));
  if (token === null)
    throw ApiError.authRequired().withHint("Sign in on this server in the browser first.");
  const session = resolveBrowserSession(st.db, hash(token), now(st));
  if (session === null)
    throw ApiError.authInvalid().withHint("The browser session ended. Sign in again.");
  const csrf = headers.get(CSRF_HEADER);
  if (csrf === null || !hashEq(hash(csrf), session.csrf_hash)) {
    throw new ApiError("auth.csrf", "The CSRF token is missing or wrong.").withHint(
      "Reload the page and try again.",
    );
  }
  return session;
}

/** A full-scope browser session that passed the CSRF check. */
export function browserCaller(headers: Headers, st: AppState): BrowserSession {
  const session = anyBrowserCaller(headers, st);
  if (session.scope !== "full") {
    throw new ApiError("auth.recovery_only", "A recovery session may only add a passkey.").withHint(
      "Register a new passkey, then sign in with it.",
    );
  }
  return session;
}

/** The credential a request was authenticated with, kept so a long-lived connection can check it again. */
export type Credential = { kind: "bearer"; hash: Hash } | { kind: "session"; hash: Hash };

/** The account (and device) behind a bearer token or a full browser session. */
export interface AccountCaller {
  account_id: string;
  device_id: string;
  credential: Credential;
}

/** A request with an `Authorization` header is judged by the token alone. */
export function accountCaller(headers: Headers, st: AppState): AccountCaller {
  if (headers.has("authorization")) {
    const tokenHash = hash(bearer(headers));
    const c = resolveCaller(st, tokenHash);
    return {
      account_id: c.account.id,
      device_id: c.device.id,
      credential: { kind: "bearer", hash: tokenHash },
    };
  }
  const s = browserCaller(headers, st);
  return {
    account_id: s.account_id,
    device_id: s.device_id,
    credential: { kind: "session", hash: s.session_hash },
  };
}

/** Whether `who`'s credential still authenticates the same account and device. */
export function isLive(st: AppState, who: AccountCaller): boolean {
  if (who.credential.kind === "bearer") {
    const r = resolveAccountToken(st.db, who.credential.hash);
    return r !== null && r.account_id === who.account_id && r.device_id === who.device_id;
  }
  const s = resolveBrowserSession(st.db, who.credential.hash, now(st));
  return (
    s !== null &&
    s.scope === "full" &&
    s.account_id === who.account_id &&
    s.device_id === who.device_id
  );
}
