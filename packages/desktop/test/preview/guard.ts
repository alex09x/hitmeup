/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Who may use the live preview (live.ts), which drives a real network process
// with a signed-in desktop. On a loopback address it stays open to the
// machine itself; on any other it asks a random token, said once at start
// (`/?t=TOKEN`). Its WebSocket takes only its own page (the Origin a browser
// sends), so another site open in the same browser cannot drive it; on
// loopback the request must name a loopback host too (another site's name
// made to point at this machine is refused), and `/say` is a POST with a
// header of its own, which no other site's page can send without asking
// first (CORS). It is plain HTTP: off loopback, for a network you trust (the
// token crosses it as it is). Only a loopback address (127.x.x.x, ::1) is
// open; a name, `localhost` too, asks the token.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

/** Whether address `host` (PREVIEW_HOST, as bound) is a loopback IP address. */
export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  // An IPv6 address in any spelling, as the URL parser writes it.
  // A scoped one (fe80::1%eth0) is a link's, never loopback.
  if (isIP(h) === 6) return !h.includes("%") && new URL(`http://[${h}]/`).hostname === "[::1]";
  return isIP(h) === 4 && h.startsWith("127.");
}

/** Whether a request's host name names this machine (a loopback address, or `localhost`). */
const loopbackName = (name: string) => name.toLowerCase() === "localhost" || isLoopback(name);

/** The header `/say` needs (a page of another site cannot send it without asking first). */
export const SAY_HEADER = "hmu-preview";

export class PreviewGuard {
  /** The token asked for, on an address that is not loopback. */
  readonly token: string | undefined;

  constructor(host: string, token = randomBytes(24).toString("base64url")) {
    // An empty token would let in anyone who gives none.
    if (token === "") throw new Error("the preview's token cannot be empty");
    this.token = isLoopback(host) ? undefined : token;
  }

  /** Whether `req` may have the page, the network process or `/say`. */
  allows(req: Request): boolean {
    // On loopback, only by a loopback name: never another site's name pointed at this machine.
    if (this.token === undefined) return loopbackName(new URL(req.url).hostname);
    const given = Buffer.from(new URL(req.url).searchParams.get("t") ?? "");
    const want = Buffer.from(this.token);
    return given.length === want.length && timingSafeEqual(given, want);
  }

  /** Whether `/say` request `req` may say something: allowed, a POST, with its header. */
  maySay(req: Request): boolean {
    return this.allows(req) && req.method === "POST" && req.headers.get(SAY_HEADER) === "1";
  }

  /** Whether the WebSocket upgrade `req` comes from the preview's own page. */
  ownPage(req: Request): boolean {
    const origin = req.headers.get("origin");
    return origin !== null && origin === new URL(req.url).origin && this.allows(req);
  }
}
