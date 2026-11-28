/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The socket address hmud listens on (`listen: host:port`, IPv6 in
// brackets), as Rust's TcpListener::bind takes it.

/** `listen` split into the host and the port Bun.serve takes. */
export function splitListen(listen: string): { hostname: string; port: number } {
  const bad = () => new Error(`cannot listen on ${listen}: not a host:port address`);
  const at = listen.lastIndexOf(":");
  if (at <= 0) throw bad();
  const host = listen.slice(0, at);
  const port = listen.slice(at + 1);
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw bad();
  const bracketed = host.startsWith("[") && host.endsWith("]");
  if (!bracketed && host.includes(":")) throw bad();
  return { hostname: bracketed ? host.slice(1, -1) : host, port: Number(port) };
}
