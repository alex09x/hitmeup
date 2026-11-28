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
// first (CORS). Off loopback it serves over TLS only (previewTls), so the
// token never crosses a network in the clear. Only a loopback address
// (127.x.x.x, ::1) is open; a name, `localhost` too, asks the token.

import { createPrivateKey, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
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

/** What the preview's page may ask of the network process: its desks, and what it keeps of looks. */
const ALLOWED = new Set(["hello", "desk_start", "desk", "desk_stop", "appearance", "star"]);

/**
 * `line` from the preview's page as one command for the network process,
 * if it is one the preview allows (never a path of this machine: a CA file
 * staged or put in place, a sign-in, a hand-over).
 */
export function previewCommand(line: string): string | undefined {
  if (/[\r\n]/.test(line)) return undefined;
  try {
    const m = JSON.parse(line) as { k?: unknown; cmd?: { c?: unknown } };
    if (typeof m?.k !== "string" || !ALLOWED.has(m.k)) return undefined;
    // A desk's command names what it is; an upload reads a file of this machine by its path, and
    // the preview's page has none to give.
    const c = m.cmd?.c;
    if (m.k === "desk" && (typeof c !== "string" || c.trim() === "" || c === "upload"))
      return undefined;
    return line;
  } catch {
    return undefined;
  }
}

/**
 * The preview's TLS: none on loopback (nothing crosses a network), and off
 * it only with a certificate and its key (PEM file paths), else why it
 * cannot start: its token must never cross a network in the clear.
 */
export function previewTls(
  guard: PreviewGuard,
  cert: string | undefined,
  key: string | undefined,
): { cert: string; key: string } | undefined | Error {
  if (guard.token === undefined) return undefined;
  if (!cert || !key)
    return new Error(
      "off loopback it serves over TLS only: set PREVIEW_CERT and PREVIEW_KEY (PEM files), or PREVIEW_HOST=127.0.0.1",
    );
  // Read and checked now, so a wrong file is said before anything starts.
  try {
    const c = readFileSync(cert, "utf8");
    const k = readFileSync(key, "utf8");
    // The key must be the certificate's own: a pair from two files that do not go together is
    // refused here, not by the server once everything has started.
    if (!new X509Certificate(c).checkPrivateKey(createPrivateKey(k)))
      return new Error("PREVIEW_KEY is not the key of PREVIEW_CERT");
    return { cert: c, key: k };
  } catch (e) {
    return new Error(
      `PREVIEW_CERT or PREVIEW_KEY is not a PEM certificate and key: ${(e as Error).message}`,
    );
  }
}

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
