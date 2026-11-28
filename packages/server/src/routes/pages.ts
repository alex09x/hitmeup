/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Browser pages (hitmeup-server routes/pages.rs): setup, sign-in, recovery,
// invite and home (the device approval page is device-page.ts). Each page is
// static HTML plus `/assets/auth.js`; data goes in escaped `data-*`
// attributes.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError } from "@hitmeup/proto";
import type { ServerDb } from "@hitmeup/store";
import { accountById, countAccounts } from "@hitmeup/store/src/server/accounts.ts";
import type { Context } from "hono";
import { pageSession } from "../auth.ts";
import { csrfCookieName } from "../config.ts";
import type { AppState } from "../state.ts";

const CSP =
  "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** `setup.already_done`. */
export const alreadyDone = () =>
  new ApiError("setup.already_done", "This server is already set up.").withHint(
    "Sign in with your passkey instead.",
  );

/** First check of every setup step: once an account exists, setup is closed (before the token is looked at). */
export function setupGuard(db: ServerDb): void {
  if (countAccounts(db) > 0) throw alreadyDone();
}

/** HTML-escape text for element content and attribute values. */
export const esc = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/**
 * A same-origin path to go to after sign-in, or `/`. Rejects anything a
 * browser could resolve to another origin: `//host`, `/\host`, encoded
 * variants, schemes and control characters.
 */
export function safeNext(raw: string | null): string {
  if (raw === null) return "/";
  const decoded = new URLSearchParams(`x=${raw}`).get("x") ?? "";
  const bad = (s: string) =>
    !s.startsWith("/") ||
    s.startsWith("//") ||
    s.includes("\\") ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
    /[\u{0}-\u{1f}\u{7f}-\u{9f}]|\s/u.test(s);
  return bad(raw) || bad(decoded) || new TextEncoder().encode(raw).length > 512 ? "/" : raw;
}

const STYLE =
  "body{margin:0;min-height:100vh;display:grid;place-items:center;" +
  "background:#08080B;color:#E4E4E9;font:16px/1.5 Manrope,system-ui,sans-serif}" +
  "main{width:min(420px,100% - 32px);padding:32px 0}h1{font-size:24px;margin:0 0 8px}" +
  "p{color:#A1A1AA}label{display:block;font-size:14px;margin:14px 0 6px;color:#C9C9D1}" +
  "input{box-sizing:border-box;width:100%;padding:10px 12px;border-radius:10px;" +
  "border:1px solid rgba(255,255,255,.12);background:#101015;color:#F2F2F5;font:inherit}" +
  "button{margin-top:18px;padding:10px 16px;border-radius:10px;border:0;font:inherit;" +
  "font-weight:600;background:#FF8A3D;color:#08080B;cursor:pointer}" +
  "button.ghost{background:transparent;color:#E4E4E9;border:1px solid rgba(255,255,255,.16)}" +
  "button+button{margin-left:8px}" +
  "dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:16px 0}dt{color:#8A8A93}dd{margin:0}" +
  "pre{background:#101015;padding:14px;border-radius:10px;font:14px/1.6 'JetBrains Mono',monospace}" +
  ".msg{min-height:1.5em;margin-top:14px}.err{color:#FF6B6B}a{color:#FFB27A}";

/** A page with the shared head, `data-page=name` and extra `data` attributes. */
export function page(
  st: AppState,
  status: number,
  name: string,
  title: string,
  data: string,
  body: string,
): Response {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${title} · hitmeup</title><style>${STYLE}</style></head>` +
    `<body data-page="${name}" data-csrf-cookie="${csrfCookieName(st.config)}"${data}><main><h1>${title}</h1>${body}` +
    '<div id="msg" class="msg" role="status"></div></main>' +
    '<script src="/assets/auth.js"></script></body></html>';
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": CSP,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

let authJsText: string | null = null;

/** `GET /assets/auth.js`. */
export function authJs(): Response {
  authJsText ??= readFileSync(join(import.meta.dir, "..", "..", "assets", "auth.js"), "utf8");
  return new Response(authJsText, {
    headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" },
  });
}

const redirect = (to: string) => new Response(null, { status: 303, headers: { location: to } });

/** The username of the signed-in, full-scope person, or null. */
function signedIn(c: Context, st: AppState): string | null {
  const s = pageSession(c.req.raw.headers, st);
  if (s === null || s.scope === "recovery") return null;
  try {
    return accountById(st.db, s.account_id)?.username ?? null;
  } catch {
    return null;
  }
}

const SIGNUP_FIELDS =
  '<form id="form"><label for="username">Username</label>' +
  '<input id="username" required autocomplete="username" pattern="[a-z0-9][a-z0-9_-]{0,63}">' +
  '<label for="display_name">Display name</label><input id="display_name">';

const CODES_NOTE =
  'each works once and they are shown only now.</p><pre id="codes"></pre><a href="/">Continue</a></div>';

/**
 * `GET /invite/{token}`: join a project from an invite: a new person makes
 * an account with a passkey; a signed-in one just joins. The invite itself is
 * checked by the API calls (never shown here).
 */
export function invite(c: Context, st: AppState): Response {
  const token = c.req.param("token") ?? "";
  const name = signedIn(c, st);
  // The path back, percent-encoded as Rust does it (unreserved bytes and `/` kept).
  const back = [...new TextEncoder().encode(`/invite/${token}`)]
    .map((b) => {
      const ch = String.fromCharCode(b);
      return /[A-Za-z0-9\-_.~/]/.test(ch)
        ? ch
        : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
  const join =
    name !== null
      ? `<form id="join"><p>Signed in as <b>${esc(name)}</b>.</p><button type="submit">Join as ${esc(name)}</button></form>`
      : `<p id="signin">Already have an account? <a href="/login?next=${esc(back)}">Sign in</a>, then join from this page.</p>`;
  return page(
    st,
    200,
    "invite",
    "Join a project",
    ` data-token="${esc(token)}"`,
    "<p>New here? Create your account; your device will ask for a passkey.</p>" +
      `${SIGNUP_FIELDS}<button type="submit">Create account and join</button></form>${join}` +
      '<div id="done" hidden><p id="joined"></p><p>Keep these recovery codes somewhere safe; ' +
      CODES_NOTE,
  );
}

/** `GET /setup/{token}`: create the owner and the first passkey. */
export function setup(c: Context, st: AppState): Response {
  const token = c.req.param("token") ?? "";
  try {
    setupGuard(st.db);
  } catch (e) {
    if (e instanceof ApiError && e.code === "setup.already_done") {
      return page(
        st,
        409,
        "done",
        "Already set up",
        "",
        '<p>This server already has an owner. <a href="/login">Sign in</a>.</p>',
      );
    }
    throw e;
  }
  return page(
    st,
    200,
    "setup",
    "Set up hitmeup",
    ` data-token="${esc(token)}"`,
    "<p>Create the owner account. Your device will ask for a passkey.</p>" +
      `${SIGNUP_FIELDS}<button type="submit">Create passkey</button></form>` +
      '<div id="done" hidden><p>Done. Keep these recovery codes somewhere safe; ' +
      CODES_NOTE,
  );
}

/** `GET /login?next=…`. */
export function login(c: Context, st: AppState): Response {
  const next = safeNext(c.req.query("next") ?? null);
  return page(
    st,
    200,
    "login",
    "Sign in",
    ` data-next="${esc(next)}"`,
    '<form id="form"><label for="username">Username</label>' +
      '<input id="username" required autocomplete="username webauthn">' +
      '<button type="submit">Sign in with a passkey</button></form>' +
      '<p><a href="/recover">Lost your passkey?</a></p>',
  );
}

/**
 * `GET /recover`: redeem a recovery code, then register a passkey. A live
 * recovery session resumes at the registration step, so cancelling the
 * passkey prompt never costs a second code.
 */
export function recover(c: Context, st: AppState): Response {
  const scope = pageSession(c.req.raw.headers, st)?.scope ?? null;
  if (scope === "full") return redirect("/");
  const step = scope === "recovery" ? "register" : "redeem";
  return page(
    st,
    200,
    "recover",
    "Recover access",
    ` data-step="${step}"`,
    "<p>Use one recovery code, then register a new passkey.</p>" +
      '<form id="redeem" hidden><label for="username">Username</label>' +
      '<input id="username" required autocomplete="username">' +
      '<label for="code">Recovery code</label><input id="code" required autocomplete="off">' +
      '<button type="submit">Use code</button></form>' +
      '<form id="register" hidden><p>The code is accepted. This step stays open for ' +
      "15 minutes and you can retry it.</p>" +
      '<button type="submit">Register a new passkey</button></form>',
  );
}

/** `GET /`: who is signed in. */
export function home(c: Context, st: AppState): Response {
  const s = pageSession(c.req.raw.headers, st);
  if (s === null) return redirect("/login");
  if (s.scope === "recovery") return redirect("/recover");
  let name = "";
  try {
    name = accountById(st.db, s.account_id)?.username ?? "";
  } catch {}
  return page(
    st,
    200,
    "home",
    "hitmeup",
    "",
    `<p>Signed in as <b>${esc(name)}</b>. Use <code>hmu login</code> in a terminal to connect a device.</p>` +
      '<a href="/app">Open the work board</a> ' +
      '<button type="button" id="logout" class="ghost">Sign out</button>',
  );
}
