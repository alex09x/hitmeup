/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The server-to-server signature profile (hitmeup-server fed/sig.rs): HTTP
// Message Signatures (RFC 9421) with one fixed, mandatory shape, and the
// body digest of RFC 9530.
//
// - Covered components, exactly and in this order: `@method`,
//   `@target-uri`, `content-digest` (`sha-256`).
// - Parameters: `created`, `expires` (at most 5 minutes after `created`),
//   `nonce`, `keyid`, `alg="ed25519"`. Label `hmu`.
// - A receiver rejects: another shape, a digest that doesn't match the body,
//   `created` in the future (beyond 30 s of skew), an expired or too-long
//   window, a nonce seen within its window, an unknown key, a bad signature.

import { createHash } from "node:crypto";
import { signWith, verifyStrict } from "../ed25519.ts";

/** The longest signature window, seconds. */
export const MAX_WINDOW_S = 300;
/** Clock skew allowed for `created`, seconds. */
export const SKEW_S = 30;
const COMPONENTS = '("@method" "@target-uri" "content-digest")';

/** Why a request was refused (fed/sig.rs SigError). */
export type SigError =
  | { kind: "missing"; header: string }
  | { kind: "shape"; why: string }
  | { kind: "digest" }
  | { kind: "time"; why: string }
  | { kind: "replay" }
  | { kind: "unknown_key"; key: string }
  | { kind: "bad" }
  /** The nonce store failed: the request may be fine; try again later. */
  | { kind: "storage"; why: string };

/** A SigError as Rust's Display shows it. */
export function sigText(e: SigError): string {
  switch (e.kind) {
    case "missing":
      return `missing ${e.header}`;
    case "shape":
      return `signature shape: ${e.why}`;
    case "digest":
      return "content-digest does not match the body";
    case "time":
      return `signature time: ${e.why}`;
    case "replay":
      return "nonce already used";
    case "unknown_key":
      return `unknown key ${e.key}`;
    case "bad":
      return "bad signature";
    case "storage":
      return `the nonce store failed: ${e.why}`;
  }
}

/** A thrown SigError. */
export class SigRefused extends Error {
  constructor(readonly sig: SigError) {
    super(sigText(sig));
  }
}

const refuse = (e: SigError): never => {
  throw new SigRefused(e);
};

/** `sha-256=:<base64>:` of `body` (RFC 9530). */
export const contentDigest = (body: Uint8Array | string) =>
  `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;

export const params = (
  created: number | bigint,
  expires: number | bigint,
  nonce: string,
  keyid: string,
) =>
  `${COMPONENTS};created=${created};expires=${expires};nonce="${nonce}";keyid="${keyid}";alg="ed25519"`;

/** The signature base (RFC 9421 §2.5). */
export const base = (method: string, uri: string, digest: string, sigParams: string) =>
  `"@method": ${method.toUpperCase()}\n"@target-uri": ${uri}\n"content-digest": ${digest}\n"@signature-params": ${sigParams}`;

/** A request to sign: method, target URI, body. */
export interface Req {
  method: string;
  uri: string;
  body: Uint8Array | string;
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** The headers that sign `r`: content-digest, signature-input, signature. `now` is unix seconds. */
export function sign(
  r: Req,
  keyid: string,
  seed: Uint8Array,
  now: number,
  windowS: number,
  nonce: string,
) {
  const digest = contentDigest(r.body);
  const p = params(now, now + Math.min(windowS, MAX_WINDOW_S), nonce, keyid);
  const sig = signWith(seed, base(r.method, r.uri, digest, p));
  return {
    "content-digest": digest,
    "signature-input": `hmu=${p}`,
    signature: `hmu=:${b64(sig)}:`,
  };
}

/** Where spent nonces are kept: true when `key` (valid until `expires`) was not seen; throws when the store failed. */
export type Spend = (key: string, expires: number, now: number) => boolean;

/** Nonces in memory (tests, tools), at most CAP at a time: when full, a new nonce is refused. */
export function memoryNonces(cap = 100_000): Spend {
  const m = new Map<string, number>();
  return (key, expires, now) => {
    for (const [k, until] of m) if (until <= now) m.delete(k);
    if (m.has(key)) return false;
    if (m.size >= cap) throw new Error("the nonce store is full");
    m.set(key, expires);
    return true;
  };
}

/** What a verified request carried: the signing key, its nonce and body digest (a signed answer covers both). */
export interface Verified {
  key_id: string;
  nonce: string;
  digest: string;
}

const answerBase = (nonce: string, reqDigest: string, answer: string) =>
  `hmu-answer\n${nonce}\n${reqDigest}\n${answer}`;

/** Sign `answer` (the exact text sent) to the request `v`. */
export const signAnswer = (v: Verified, answer: string, seed: Uint8Array) =>
  b64(signWith(seed, answerBase(v.nonce, v.digest, answer)));

/** Decode standard base64 strictly; null when it is not. */
function unb64(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  return new Uint8Array(Buffer.from(s, "base64"));
}

/** Check an answer to our request (`nonce`, `reqDigest`) signed by `key` (32 bytes). */
export function verifyAnswer(
  nonce: string,
  reqDigest: string,
  answer: string,
  sigB64: string,
  key: Uint8Array,
): void {
  const raw = unb64(sigB64);
  if (raw === null || raw.length !== 64) refuse({ kind: "bad" });
  if (!verifyStrict(key, answerBase(nonce, reqDigest, answer), raw as Uint8Array))
    refuse({ kind: "bad" });
}

/** One parameter value: `name=123` or `name="text"`. */
function param(s: string, name: string): string | null {
  for (const p of s.split(";")) {
    const eq = p.indexOf("=");
    if (eq >= 0 && p.slice(0, eq) === name) return p.slice(eq + 1).replace(/^"+|"+$/g, "");
  }
  return null;
}

/** An i64 as Rust's `parse::<i64>` reads it (as a BigInt, so extremes stay exact), or null. */
function int(v: string | null): bigint | null {
  if (v === null || !/^[+-]?\d+$/.test(v)) return null;
  const n = BigInt(v);
  return n >= -(2n ** 63n) && n < 2n ** 63n ? n : null;
}

/**
 * Check a request's signature, then spend its nonce. `header` gives a header
 * by lower-case name; `key` the pinned key (32 bytes) for a key id. Throws a
 * SigRefused.
 */
export function verify(
  method: string,
  uri: string,
  body: Uint8Array | string,
  header: (name: string) => string | null,
  now: number,
  spend: Spend,
  key: (id: string) => Uint8Array | null,
): Verified {
  const digest = header("content-digest") ?? refuse({ kind: "missing", header: "content-digest" });
  const input = header("signature-input") ?? refuse({ kind: "missing", header: "signature-input" });
  const sig = header("signature") ?? refuse({ kind: "missing", header: "signature" });
  if (!input.startsWith("hmu=")) refuse({ kind: "shape", why: "label is not hmu" });
  const p = input.slice(4);
  if (!p.startsWith(COMPONENTS)) {
    refuse({ kind: "shape", why: "components must be @method, @target-uri, content-digest" });
  }
  const rest = p.slice(COMPONENTS.length);
  const created = int(param(rest, "created"));
  const expires = int(param(rest, "expires"));
  if (created === null || expires === null)
    refuse({ kind: "shape", why: "created and expires are required" });
  const nonce = param(rest, "nonce");
  const keyid = param(rest, "keyid");
  if (nonce === null || keyid === null || nonce === "" || keyid === "") {
    refuse({ kind: "shape", why: "nonce and keyid are required" });
  }
  const [c, e, n, k] = [created as bigint, expires as bigint, nonce as string, keyid as string];
  if (param(rest, "alg") !== "ed25519") refuse({ kind: "shape", why: "alg must be ed25519" });
  // The exact parameters we sign; anything else is another shape (a BigInt prints as Rust prints an i64).
  if (p !== params(c, e, n, k)) refuse({ kind: "shape", why: "unexpected parameters" });
  if (digest !== contentDigest(body)) refuse({ kind: "digest" });
  // Untrusted numbers: compared as BigInts, so nothing overflows.
  const t = BigInt(now);
  if (c > t + BigInt(SKEW_S)) refuse({ kind: "time", why: "created in the future" });
  if (e <= t) refuse({ kind: "time", why: "expired" });
  const w = e - c;
  if (w < 1n || w > BigInt(MAX_WINDOW_S))
    refuse({ kind: "time", why: "window longer than 5 minutes" });
  const vk = key(k) ?? refuse({ kind: "unknown_key", key: k });
  const m = /^hmu=:(.*):$/.exec(sig);
  const raw = m === null ? null : unb64(m[1] ?? "");
  if (raw === null || raw.length !== 64) refuse({ kind: "bad" });
  if (!verifyStrict(vk, base(method, uri, digest, p), raw as Uint8Array)) refuse({ kind: "bad" });
  // Only a valid signature spends its nonce.
  let fresh: boolean;
  try {
    fresh = spend(`${k}/${n}`, Number(e), now);
  } catch (err) {
    return refuse({ kind: "storage", why: err instanceof Error ? err.message : String(err) });
  }
  if (!fresh) refuse({ kind: "replay" });
  return { key_id: k, nonce: n, digest };
}
