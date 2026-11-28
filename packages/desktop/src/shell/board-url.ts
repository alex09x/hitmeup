/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the board window (board.ts) opens and where it may go: only a one-time
// board link of the sign-in's own server, then only pages of that server.
// The link, its server and its CA file come from the network process itself
// (its answer to the board event), never from the page: the shell takes that
// answer off the line, opens the board, and passes the page only whether it
// opened (no link: it carries a sign-in).

import type { BoardLink } from "../protocol.ts";

/** `x` as a board link, if it is one. */
export function boardLinkOf(x: unknown): BoardLink | undefined {
  if (typeof x !== "object" || x === null) return undefined;
  const { url, server, ca } = x as Record<string, unknown>;
  if (typeof url !== "string" || typeof server !== "string") return undefined;
  if (ca !== undefined && typeof ca !== "string") return undefined;
  return ca === undefined ? { url, server } : { url, server, ca };
}

/** The link's origin, if it is a one-time board link of the sign-in's own server (never another's). */
export function boardOrigin(link: BoardLink): string | undefined {
  try {
    const u = new URL(link.url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    if (u.pathname !== "/login/link" || (u.searchParams.get("code") ?? "") === "") return undefined;
    return u.origin === new URL(link.server).origin ? u.origin : undefined;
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

/**
 * Whether request `url` of a board session goes to `origin` (a WebSocket as
 * its http origin). Of the other schemes, only the page's own data: and
 * blob: do (the failure page, files it makes); never file: or any other.
 */
export function sameEndpoint(url: string, origin: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const scheme = ({ "ws:": "http:", "wss:": "https:" } as Record<string, string>)[u.protocol];
  const p = scheme ?? u.protocol;
  if (p !== "http:" && p !== "https:") return p === "data:" || p === "blob:";
  // URL will not turn ws: into http: by assignment (special schemes): compare the parts.
  const o = new URL(origin);
  const port = (x: string, proto: string) => x || (proto === "https:" ? "443" : "80");
  return (
    p === o.protocol && u.hostname === o.hostname && port(u.port, p) === port(o.port, o.protocol)
  );
}

/**
 * The network process's `line` as the page gets it. A desk's `board_link`
 * answer (only for a desk the page runs: desk-ids.ts drops the rest first)
 * is opened with `open` (undefined, or why it did not open) and passed on as
 * a `board` event, without the link; every other line is passed on as it is.
 * Its `ok` says the window opened: a link that then does not load says so in
 * that window (board.ts), where the person is looking.
 */
export function takeBoard(line: string, open: (link: BoardLink) => string | undefined): string {
  let m: {
    k?: unknown;
    desk?: unknown;
    ev?: { e?: unknown; result?: { ok?: unknown; value?: unknown; why?: unknown } };
  };
  try {
    m = JSON.parse(line);
  } catch {
    return line;
  }
  if (m?.k !== "desk" || m.ev?.e !== "board_link") return line;
  const r = m.ev.result;
  let why: string | undefined;
  // The network side's why, with any address in it left out: never a link for the page.
  if (r?.ok !== true)
    why =
      typeof r?.why === "string"
        ? r.why.replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, "…")
        : "The board link did not come.";
  else {
    const link = boardLinkOf(r.value);
    if (link === undefined) why = "The network side gave no board link.";
    else {
      try {
        why = open(link);
      } catch {
        // Never the link or the error's own words: either may carry the sign-in.
        why = "The board window could not be made.";
      }
    }
  }
  const result = why === undefined ? { ok: true, value: null } : { ok: false, why };
  // Only what the page needs: never anything else of the network side's line.
  return JSON.stringify({ k: "desk", desk: m.desk, ev: { e: "board", result } });
}
