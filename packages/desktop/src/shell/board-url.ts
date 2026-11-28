/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the board window (board.ts) opens and where it may go: only a server's
// one-time board link, then only pages of that same server.

/** The link's origin, if `url` is a server's one-time board link. */
export function boardOrigin(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return u.pathname === "/login/link" ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `url` stays on the board's server `origin`. */
export function onServer(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}
