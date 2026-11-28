/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The web board's pages (hitmeup-server routes/work_web.rs): the page
// shell at `/app` and below, for a signed-in person, and its compiled files
// at `/assets/work/{file}`, from the configured web asset directory or the
// built-in files of packages/web.

import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import { pageSession } from "../auth.ts";
import { csrfCookieName } from "../config.ts";
import type { AppState } from "../state.ts";
import { ofDirectoryWithShell, publicType, WEB_VERSION_HEADER, webDir } from "../web-version.ts";
import { esc } from "./pages.ts";

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** A regular file of `dir`; null when it is missing or not a regular file. */
function liveFile(dir: string, file: string): Uint8Array | null {
  const path = join(dir, file);
  try {
    if (!lstatSync(path).isFile()) return null;
    return new Uint8Array(readFileSync(path));
  } catch {
    return null;
  }
}

/** `GET /app`, `/app/` and `/app/{screen}`. */
export function shell(c: Context, st: AppState): Response {
  const session = pageSession(c.req.raw.headers, st);
  if (session === null) {
    const next = new URLSearchParams({ next: new URL(c.req.url).pathname }).toString();
    return c.redirect(`/login?${next}`, 303);
  }
  if (session.scope === "recovery") return c.redirect("/recover", 303);
  const dir = webDir(st.config.web_assets);
  const bytes = dir === null ? null : liveFile(dir, "index.html");
  if (dir === null || bytes === null) return c.body(null, 404);
  // The page keeps the version it was given with as its own: the version of the very shell bytes it gets.
  const web = ofDirectoryWithShell(dir, bytes);
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return c.body(null, 404);
  }
  html = html
    .replaceAll("{{csrf_cookie}}", csrfCookieName(st.config))
    .replaceAll("{{account}}", esc(session.account_id))
    .replaceAll("{{web_version}}", esc(web));
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": CSP,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };
  if (web !== "") headers[WEB_VERSION_HEADER] = web;
  return new Response(html, { headers });
}

const tagOf = (bytes: Uint8Array) => `"${createHash("sha256").update(bytes).digest("base64url")}"`;

/** Whether an `If-None-Match` value names `tag` (or `*`), weak or strong. */
function fresh(values: string | undefined, tag: string): boolean {
  if (values === undefined) return false;
  if (values.trim() === "*") return true;
  const parts: string[] = [];
  let quoted = false;
  let cur = "";
  for (const ch of values) {
    if (ch === '"') quoted = !quoted;
    if (ch === "," && !quoted) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).some((p) => (p.startsWith("W/") ? p.slice(2) : p) === tag);
}

/** `GET /assets/work/{file}`. */
export function asset(c: Context, st: AppState): Response {
  const file = c.req.param("file") ?? "";
  const type = publicType(file);
  const dir = webDir(st.config.web_assets);
  if (type === null || dir === null) return c.body(null, 404);
  const bytes = liveFile(dir, file);
  if (bytes === null) return c.body(null, 404);
  const tag = tagOf(bytes);
  const headers = {
    "content-type": type,
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
    etag: tag,
  };
  if (fresh(c.req.header("if-none-match"), tag))
    return new Response(null, { status: 304, headers });
  return new Response(bytes as Uint8Array<ArrayBuffer>, { headers });
}
