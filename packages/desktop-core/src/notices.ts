/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sign-in and connection notices (crates/hitmeup-desktop-core/src/
// notices.rs): what the window says when this device's sign-in is no longer
// taken, when a sign-in fails, when the server's certificate is not trusted,
// when the connection waits, and when a chat can no longer be read. Each
// says what happened and what to do; the raw error is kept where it helps.

const UNTRUSTED = ["unknownissuer", "unknown issuer", "not trusted", "self-signed", "self signed"];

/**
 * Whether error text `why` says the server's certificate is not trusted by
 * this computer (Rust's rustls: `UnknownIssuer`; Bun's TLS: "unable to
 * verify the first certificate", "self-signed certificate").
 */
export function untrusted(why: string): boolean {
  const w = why.toLowerCase();
  if (w.includes("unable to verify the first certificate")) return true;
  return w.includes("certificate") && UNTRUSTED.some((k) => w.includes(k));
}

/** The host of server address `server` (`https://hitmeup.local:8443` -> `hitmeup.local:8443`). */
export function host(server: string): string {
  const at = server.indexOf("://");
  const rest = at < 0 ? server : server.slice(at + 3);
  return rest.split("/")[0] ?? rest;
}

/** The certificate notice for server `server`; `then` says where the CA file goes. */
export const untrustedLine = (server: string, then: string) =>
  `The server's certificate isn't trusted by this computer (${host(server)}). Ask the admin for the CA file, then ${then}. Nothing was sent.`;

/**
 * Why the desk asks to sign in again (`why`: the server's refusal, or a
 * certificate this computer does not trust), as the first run says it for
 * server `server`. The server does not say why a sign-in is refused: nothing
 * is guessed; its own words are kept.
 */
export function signInAgain(why: string, server: string): string {
  if (untrusted(why)) return untrustedLine(server, "add it below");
  if (why.startsWith("auth.invalid") || why.startsWith("auth.required")) {
    return `This device's sign-in is no longer accepted (the server says: ${why}). Sign in again to continue; if that is refused too, ask the server's admin.`;
  }
  return `Sign in again: ${why}`;
}

/** A sign-in to `server` that failed with `why`, as the first run says it. */
export function signInFailed(why: string, server: string): string {
  if (untrusted(why)) return untrustedLine(server, "add it below");
  if (why.startsWith("auth.expired")) {
    return "The approval code expired before it was approved. Continue to start again, then approve this device in the browser.";
  }
  if (why.startsWith("auth.denied")) return "The sign-in was denied in the browser.";
  return why;
}

/** The desk's line while offline: the certificate notice when that is why (`why`: the last failure), else when it is tried again. */
export function offlineLine(why: string, server: string, secs: number): string {
  if (untrusted(why)) return untrustedLine(server, "add it in Settings › Servers");
  return `Offline · trying again in ${secs} s`;
}

/** Chat `chat` (`#release`) can no longer be read. */
export const lostAccess = (chat: string) =>
  `You don't have access to ${chat} any more. Messages you had loaded stay hidden.`;
