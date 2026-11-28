/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The first run (crates/hitmeup-desktop-core/src/firstrun.rs), without a
// window: the server address as typed becomes an origin, and the device
// code's countdown.

// The one file, not the package: the window bundles this (view.ts).
import { parseOrigin } from "@hitmeup/proto/src/origin.ts";

/**
 * The server origin for what was typed: `https://` when no scheme is given;
 * plain `http://` only for this machine (the client's own rule). Throws why
 * not.
 */
export function serverOrigin(typed: string): string {
  const t = typed.trim();
  if (t === "") throw new Error("Enter your server's address.");
  const full = t.includes("://") ? t : `https://${t}`;
  return parseOrigin(full.replace(/\/+$/, ""));
}

/** Whether `c` is a control or a whitespace character, or a backslash. */
const unsafe = (c: string) => /[\p{Cc}\s\\]/u.test(c);

/**
 * The approval page `url` the server named, if it is safe to hand to the
 * system's opener: an `http(s)` URL on the SAME origin as the server
 * `origin` the person chose, no user info, a plain path. Anything else (a
 * `file:` or application scheme, another host) is refused with why.
 */
export function approvalUrl(url: string, origin: string): string {
  const refuse = () =>
    new Error(`The server named an approval page that is not safe to open: ${JSON.stringify(url)}`);
  const sep = url.indexOf("://");
  if (sep < 0) throw refuse();
  const scheme = url.slice(0, sep);
  const rest = url.slice(sep + 3);
  const cut = rest.search(/[/?#]/);
  const at = cut < 0 ? rest.length : cut;
  const authority = rest.slice(0, at);
  const path = rest.slice(at);
  let pageOrigin: string;
  try {
    pageOrigin = parseOrigin(`${scheme}://${authority}`);
  } catch {
    throw refuse();
  }
  const plain = ![...path].some(unsafe);
  const shaped = path === "" || path.startsWith("/") || path.startsWith("?");
  if (pageOrigin !== origin || !plain || !shaped) throw refuse();
  return `${pageOrigin}${path}`;
}

/** What the countdown says with `leftMs` until the code expires: `9:41`, or that it expired. */
export function countdown(leftMs: number): string {
  if (leftMs <= 0) return "the code expired: start again";
  const s = Math.trunc((leftMs + 999) / 1000);
  return `the code expires in ${Math.trunc(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** How this device is named in the device list. */
export function deviceName(env: (k: string) => string | undefined): string {
  const host = env("HITMEUP_DEVICE_NAME") ?? env("HOSTNAME") ?? env("COMPUTERNAME");
  if (host === undefined || host.trim() === "") return "desktop";
  return [...host.trim()].slice(0, 60).join("");
}
