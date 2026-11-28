/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// ULIDs as the Rust `ulid` crate makes and parses them: 26 Crockford base32
// characters, 48 bits of unix ms then 80 random bits.

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new ULID at `now` (unix ms). */
export function ulid(now: number = Date.now()): string {
  const random = crypto.getRandomValues(new Uint8Array(10));
  let value = BigInt(now) & ((1n << 48n) - 1n);
  for (const b of random) value = (value << 8n) | BigInt(b);
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = ALPHABET[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

/**
 * Whether `s` parses as a ULID, as `str::parse::<Ulid>` of ulid 3.0 does:
 * 26 characters of the alphabet, either case. (That parser lets the top
 * bits of the first character overflow, so any of them is taken.)
 */
export function isUlid(s: string): boolean {
  return /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(s);
}

/**
 * Whether `s` has the shape of an object id. Such strings are looked up as
 * ids only, and are not allowed as names, so a name can never redirect an
 * id lookup.
 */
export function looksLikeId(s: string): boolean {
  return isUlid(s);
}
