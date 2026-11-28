/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Canonical JSON for digests and signatures (crates/hitmeup-proto/src/canonical.rs):
// object keys sorted by their UTF-8 bytes at every depth, no spaces, scalars
// as JSON writes them. JSON.stringify keeps insertion order, so it is not
// canonical on its own.

const encoder = new TextEncoder();
const byBytes = (a: string, b: string) => Buffer.compare(encoder.encode(a), encoder.encode(b));

/** `v` as canonical JSON. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const keys = Object.keys(v).sort(byBytes);
    const obj = v as Record<string, unknown>;
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}
