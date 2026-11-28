/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The one rule for server origins, for hmud's public_url and for the server a
// client sends tokens to (crates/hitmeup-proto/src/origin.rs): HTTPS with any
// host, plain HTTP only for loopback, nothing but scheme, host and port.

const loopback = (host: string) =>
  host === "localhost" ||
  host.endsWith(".localhost") ||
  /^127\.\d+\.\d+\.\d+$/.test(host) ||
  host === "[::1]";

/** `raw` as a bare origin (`scheme://host[:port]`, lower-case host, default port dropped). */
export function parseOrigin(raw: string): string {
  const bad = (why: string) => new Error(`invalid server URL ${JSON.stringify(raw)}: ${why}`);
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch (e) {
    throw bad((e as Error).message);
  }
  if (u.hostname === "") throw bad("no host");
  if (u.protocol === "http:") {
    if (!loopback(u.hostname)) {
      throw bad("plain http is allowed only for localhost; use https:// (a TLS proxy is fine)");
    }
  } else if (u.protocol !== "https:") {
    throw bad("the scheme must be https (or http for localhost)");
  }
  if (u.username !== "" || u.password !== "") throw bad("credentials are not allowed");
  // An empty `?` or `#` is a query or fragment for Rust's url crate, while
  // URL drops it, so the text is checked too.
  if (u.pathname !== "/" || u.search !== "" || u.hash !== "" || /[?#]/.test(raw)) {
    throw bad("a path, query or fragment is not allowed");
  }
  return u.origin;
}
