/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Ed25519 signing from a 32-byte seed (ed25519-dalek's SigningKey), and
// verification as strict as ed25519-dalek's `verify_strict`, which
// the Rust server used: OpenSSL refuses a non-canonical S; the public key and
// the signature's R must also not be points of small order (a weak key, for
// which signatures can be made without the private key).

import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

/** The DER prefix of an ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows. */
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

const ff30 = "ff".repeat(30);

/**
 * Encodings of the points of small order, canonical and not (libsodium's
 * list), compared with the sign bit of the last byte cleared.
 */
const SMALL_ORDER = [
  `00${"00".repeat(31)}`,
  `01${"00".repeat(31)}`,
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  `ec${ff30}7f`,
  `ed${ff30}7f`,
  `ee${ff30}7f`,
].map((h) => Buffer.from(h, "hex"));

/** Whether a 32-byte point encoding is one of small order. */
export function smallOrder(p: Uint8Array): boolean {
  if (p.length !== 32) return true;
  const q = Buffer.from(p);
  q[31] = (q[31] ?? 0) & 0x7f;
  return SMALL_ORDER.some((s) => s.equals(q));
}

/** The DER prefix of an ed25519 PKCS#8 private key; the 32-byte seed follows. */
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

const privateOf = (seed: Uint8Array) =>
  createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });

/** The 32-byte public key of a 32-byte seed. */
export function publicOf(seed: Uint8Array): Uint8Array {
  const der = createPublicKey(privateOf(seed)).export({ format: "der", type: "spki" });
  return new Uint8Array(der.subarray(SPKI_ED25519.length));
}

/** The 64-byte signature of `msg` with the key of `seed`. */
export const signWith = (seed: Uint8Array, msg: string): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(msg), privateOf(seed)));

/** Whether `sig` is `key`'s signature over `msg` as ed25519-dalek's `verify` checks it (a canonical S; weak keys are not refused). */
export function verifyPlain(key: Uint8Array, msg: string, sig: Uint8Array): boolean {
  if (key.length !== 32 || sig.length !== 64) return false;
  try {
    const k = createPublicKey({
      key: Buffer.concat([SPKI_ED25519, key]),
      format: "der",
      type: "spki",
    });
    return verify(null, Buffer.from(msg), k, sig);
  } catch {
    return false;
  }
}

/** Whether `sig` (64 bytes) is `key`'s (32 raw bytes) signature over `msg`, strictly. */
export function verifyStrict(key: Uint8Array, msg: string, sig: Uint8Array): boolean {
  if (key.length !== 32 || sig.length !== 64) return false;
  if (smallOrder(key) || smallOrder(sig.subarray(0, 32))) return false;
  try {
    const k = createPublicKey({
      key: Buffer.concat([SPKI_ED25519, key]),
      format: "der",
      type: "spki",
    });
    return verify(null, Buffer.from(msg), k, sig);
  } catch {
    return false;
  }
}
