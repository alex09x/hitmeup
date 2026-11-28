/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shared pieces of the passkey ceremonies (hitmeup-server passkey.rs):
// ceremony state, the browser nonce, new browser sessions and recovery codes.

import { ApiError, parseName, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import type { BrowserSession, Scope } from "@hitmeup/store/src/server/browser-sessions.ts";
import type { Ceremony, Purpose } from "@hitmeup/store/src/server/ceremonies.ts";
import type { Device } from "@hitmeup/store/src/server/devices.ts";
import { ceremonyCookieName } from "../config.ts";
import {
  CEREMONY_TTL_MS,
  clearCeremony,
  csrfCookie,
  getCookie,
  RECOVERY_TTL_MS,
  SESSION_TTL_MS,
  sessionCookie,
} from "../cookies.ts";
import { invalid } from "../errors.ts";
import { hash, newSecret, newUserCode, normalizeUserCode } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";

/** `res` with a `Set-Cookie` header for each of `cookies`. */
export function withCookies(res: Response, cookies: readonly string[]): Response {
  for (const k of cookies) res.headers.append("set-cookie", k);
  return res;
}

/** A display name: the given one, or the username when blank; at most 64 characters. */
export function displayName(given: string | null | undefined, username: string): string {
  const d = given !== null && given !== undefined && given.trim() !== "" ? given : username;
  if ([...d].length > 64) throw invalid("`display_name` must be at most 64 characters.");
  return d;
}

/** A username for a new account, or `invalid`. */
export function newUsername(typed: string): string {
  try {
    return parseName(typed);
  } catch {
    throw invalid("`username` must be 1-64 of a-z, 0-9, `_`, `-`.");
  }
}

/** Number of recovery codes issued at setup. */
export const RECOVERY_CODES = 10;

/** `auth.ceremony_invalid`. */
export const ceremonyInvalid = () =>
  new ApiError(
    "auth.ceremony_invalid",
    "The sign-in step is unknown, expired or already used.",
  ).withHint("Start again from the page in the same browser.");

/** `auth.challenge_invalid` for a WebAuthn verification failure (the cause is logged, never sent). */
export function challengeInvalid(cause: unknown): ApiError {
  console.info("webauthn verification failed:", cause instanceof Error ? cause.message : cause);
  return new ApiError("auth.challenge_invalid", "The passkey response was not accepted.").withHint(
    "Try again with the same passkey, or use a recovery code.",
  );
}

/** A store error with a refused ceremony as `auth.ceremony_invalid` (passkey.rs store_err). */
export const storeErr = (e: unknown): unknown =>
  isKind(e, "ceremony_rejected") ? ceremonyInvalid() : e;

/** Run `f`, mapping a refused ceremony to `auth.ceremony_invalid`. */
export function ceremonyStep<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    throw storeErr(e);
  }
}

/** A new ceremony row and the nonce for its cookie. */
export function newCeremony(
  st: AppState,
  purpose: Purpose,
  state: unknown,
  setupTokenHash: Uint8Array | null,
  accountId: string | null,
): [Ceremony, string] {
  const nonce = newSecret();
  const row: Ceremony = {
    id: ulid(),
    purpose,
    browser_nonce_hash: hash(nonce),
    setup_token_hash: setupTokenHash,
    invite_ref: null,
    account_id: accountId,
    state: JSON.stringify(state),
    expires_at: stNow(st) + CEREMONY_TTL_MS,
  };
  return [row, nonce];
}

/** Hash of the ceremony nonce cookie; `auth.ceremony_invalid` when absent. */
export function nonceHash(headers: Headers, st: AppState): Uint8Array {
  const n = getCookie(headers, ceremonyCookieName(st.config));
  if (n === null) throw ceremonyInvalid();
  return hash(n);
}

/** Parse stored ceremony state; one that does not read is a refused step. */
export function parseState<T>(s: string): T {
  try {
    return JSON.parse(s) as T;
  } catch {
    throw ceremonyInvalid();
  }
}

/** A fresh session (new token and CSRF) on browser device `deviceId`, and its cookies. */
export function sessionOn(
  st: AppState,
  accountId: string,
  deviceId: string,
  scope: Scope,
): [BrowserSession, string[]] {
  const now = stNow(st);
  const ttl = scope === "recovery" ? RECOVERY_TTL_MS : SESSION_TTL_MS;
  const token = newSecret();
  const csrf = newSecret();
  const session: BrowserSession = {
    session_hash: hash(token),
    account_id: accountId,
    device_id: deviceId,
    scope,
    csrf_hash: hash(csrf),
    created_at: now,
    expires_at: now + ttl,
  };
  return [
    session,
    [
      sessionCookie(st.config, token, ttl),
      csrfCookie(st.config, csrf, ttl),
      clearCeremony(st.config),
    ],
  ];
}

/** A new browser device and a session on it for `accountId`, with the cookies that hand them to the browser. */
export function newSession(st: AppState, accountId: string, scope: Scope, userAgent: string) {
  const now = stNow(st);
  const device: Device = {
    id: ulid(),
    account_id: accountId,
    name: "browser",
    client: [...userAgent].slice(0, 64).join(""),
    kind: "browser",
    created_at: now,
    last_seen_at: now,
    revoked_at: null,
  };
  const [session, cookies] = sessionOn(st, accountId, device.id, scope);
  return { device, session, cookies };
}

/** A typed username in canonical form, or null if it cannot be one. */
export function usernameKey(typed: string): string | null {
  try {
    return parseName(typed.trim());
  } catch {
    return null;
  }
}

/** The `User-Agent` header, or `browser`. */
export const userAgent = (headers: Headers) => headers.get("user-agent") ?? "browser";

/** Fresh recovery codes (shown once) and their hashes. */
export function newRecoveryCodes(): [string[], Uint8Array[]] {
  const shown: string[] = [];
  const hashes: Uint8Array[] = [];
  for (let i = 0; i < RECOVERY_CODES; i++) {
    const raw = `${newUserCode()}${newUserCode()}`;
    shown.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12)}`);
    hashes.push(hash(raw));
  }
  return [shown, hashes];
}

/** Hash of a typed recovery code (case, dashes and spaces ignored). */
export const recoveryHash = (typed: string) => hash(normalizeUserCode(typed));

/** The WebAuthn user handle of an account: its ULID as 16 bytes (the UUID webauthn-rs made of it). */
export function userHandle(accountId: string): Uint8Array<ArrayBuffer> {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let n = 0n;
  for (const ch of accountId.toUpperCase()) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error("an account id that is not a ULID");
    n = (n << 5n) | BigInt(v);
  }
  const out = new Uint8Array(16);
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}
