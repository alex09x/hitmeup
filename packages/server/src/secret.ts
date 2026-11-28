/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Secrets, hashes, user codes and time formatting (hitmeup-server
// secret.rs). Every secret is 32 random bytes in base64url without padding;
// the store only ever sees SHA-256 of the secret's text form.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Alphabet for user codes: no `0/O`, `1/I` lookalikes; 32 symbols. */
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** A fresh 256-bit secret as base64url text. */
export const newSecret = () => randomBytes(32).toString("base64url");

/** SHA-256 of a secret's text form. */
export const hash = (secret: string): Uint8Array =>
  new Uint8Array(createHash("sha256").update(secret).digest());

/** Constant-time equality of two digests. */
export const hashEq = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && timingSafeEqual(a, b);

/** A fresh 8-symbol user code, stored without the dash. */
export const newUserCode = () =>
  [...randomBytes(8)].map((b) => USER_CODE_ALPHABET[b & 31]).join("");

/** Canonical form of a typed user code: upper case (ASCII), dashes and spaces removed. */
export const normalizeUserCode = (input: string) =>
  [...input]
    .filter((c) => c !== "-" && c !== " ")
    .map((c) => (c >= "a" && c <= "z" ? c.toUpperCase() : c))
    .join("");

/** `ABCDEFGH` → `ABCD-EFGH` for display. */
export function displayUserCode(code: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII is the whole range \x00-\x7f.
  const ascii = /^[\x00-\x7f]*$/.test(code);
  return code.length === 8 && ascii ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/** Unix ms → RFC 3339 UTC, as Rust's `time` writes it (no trailing zeros in the fraction). */
export function rfc3339(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const iso = d.toISOString();
  const [whole, frac = ""] = iso.slice(0, -1).split(".");
  const f = frac.replace(/0+$/, "");
  return f === "" ? `${whole}Z` : `${whole}.${f}Z`;
}
