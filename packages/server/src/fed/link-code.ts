/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The link invite an admin passes to the other project's admin (hitmeup-server
// fed/link_code.rs): `hmu-link:` + base64url JSON with where the inviting
// project is, the key to pin, and a one-time token. The key travels with the
// invite, so the first contact is authenticated without a CA.

import { parseOrigin } from "@hitmeup/proto";
import { hash } from "../secret.ts";
import { canonicalId } from "./keys.ts";

const PREFIX = "hmu-link:";

export interface LinkCode {
  /** The inviting server's public URL. */
  url: string;
  /** The inviting project's id and name. */
  project: string;
  name: string;
  /** Its current key: id and public key (base64). */
  key_id: string;
  key: string;
  /** The one-time token. */
  token: string;
}

/** The code text (fields in the order Rust's serde wrote them). */
export function encode(c: LinkCode): string {
  const json = JSON.stringify({
    url: c.url,
    project: c.project,
    name: c.name,
    key_id: c.key_id,
    key: c.key,
    token: c.token,
  });
  return `${PREFIX}${Buffer.from(json).toString("base64url")}`;
}

/** Strict unpadded base64url, or null. */
function unb64url(s: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  return Buffer.from(s, "base64url");
}

const str = (v: unknown) => (typeof v === "string" ? v : null);

/**
 * Parse an invite; null if it isn't one. Its URL must be an origin by the
 * shared rule and is kept normalized; its project id must be canonical (it
 * becomes a URL path segment).
 */
export function decode(s: string): LinkCode | null {
  const t = s.trim();
  if (!t.startsWith(PREFIX)) return null;
  const raw = unb64url(t.slice(PREFIX.length));
  if (raw === null) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (v === null || typeof v !== "object") return null;
  const f = ["url", "project", "name", "key_id", "key", "token"].map((k) => str(v[k]));
  if (f.some((x) => x === null)) return null;
  const [url, project, name, key_id, key, token] = f as string[];
  let origin: string;
  try {
    origin = parseOrigin(url ?? "");
  } catch {
    return null;
  }
  if (!canonicalId(project ?? "") || token === "" || publicKey(key ?? "") === null) return null;
  return {
    url: origin,
    project: project ?? "",
    name: name ?? "",
    key_id: key_id ?? "",
    key: key ?? "",
    token: token ?? "",
  };
}

/** How an invite token is stored: base64url of its SHA-256. */
export const tokenHash = (token: string) => Buffer.from(hash(token)).toString("base64url");

/** A base64 ed25519 public key (32 bytes, a valid point), or null. */
export function publicKey(b64: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return null;
  const b = new Uint8Array(Buffer.from(b64, "base64"));
  if (b.length !== 32) return null;
  // ed25519-dalek's from_bytes refuses what does not decompress (a weak key is refused when verifying).
  return validPoint(b) ? b : null;
}

/** Keys as JSON `[{"key_id", "public"}]`. */
export const keysJson = (keys: readonly [string, Uint8Array][]) =>
  keys.map(([id, k]) => ({ key_id: id, public: Buffer.from(k).toString("base64") }));

/** Keys from `[{"key_id", "public"}]` (bad entries are dropped). */
export function parseKeys(v: unknown): [string, Uint8Array][] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((k): [string, Uint8Array][] => {
    const id = str(k?.key_id);
    const pk = publicKey(str(k?.public) ?? "");
    return id === null || pk === null ? [] : [[id, pk]];
  });
}

const P = 2n ** 255n - 19n;
const D = (-121665n * inverse(121666n)) % P;

function pow(b: bigint, e: bigint): bigint {
  let r = 1n;
  let x = ((b % P) + P) % P;
  let n = e;
  while (n > 0n) {
    if (n & 1n) r = (r * x) % P;
    x = (x * x) % P;
    n >>= 1n;
  }
  return r;
}

function inverse(x: bigint): bigint {
  return pow(x, P - 2n);
}

/** Whether 32 bytes decompress to a point of the curve (RFC 8032 §5.1.3), as ed25519-dalek's VerifyingKey::from_bytes checks. */
function validPoint(b: Uint8Array): boolean {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt((b[i] ?? 0) & (i === 31 ? 0x7f : 0xff));
  // curve25519-dalek reads a y beyond p reduced, as here.
  y %= P;
  const yy = (y * y) % P;
  const u = (yy - 1n + P) % P;
  const v = (((D * yy) % P) + 1n) % P;
  // x^2 = u / v has a root?
  const x2 = (u * inverse(v)) % P;
  if (x2 === 0n) return ((b[31] ?? 0) & 0x80) === 0;
  return pow(x2, (P - 1n) / 2n) === 1n;
}
