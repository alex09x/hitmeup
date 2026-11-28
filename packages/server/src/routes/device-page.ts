/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET /device?code=…`: the approval page (hitmeup-server
// routes/device_page.rs). It shows the pending request (client, device
// name, when) and the signed-in account before the owner decides; a typed
// code is looked up first, with a plain GET form.

import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { pendingDeviceCode } from "@hitmeup/store/src/server/device-codes.ts";
import type { Context } from "hono";
import { pageSession } from "../auth.ts";
import { displayUserCode, normalizeUserCode, rfc3339 } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { esc, page } from "./pages.ts";

const LOOKUP =
  '<form method="get" action="/device"><label for="lookup">Code shown in the terminal</label>' +
  '<input id="lookup" name="code" required autocomplete="off" placeholder="ABCD-EFGH">' +
  '<button type="submit">Look up</button></form>';

/** `s` as `application/x-www-form-urlencoded` writes it (Rust's form_urlencoded::byte_serialize). */
const formEncode = (s: string) =>
  [...new TextEncoder().encode(s)]
    .map((b) => {
      const ch = String.fromCharCode(b);
      if (/[A-Za-z0-9*\-._]/.test(ch)) return ch;
      return b === 0x20 ? "+" : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");

/** The approval page; signs in first when needed. */
export function devicePage(c: Context, st: AppState): Response {
  const raw = normalizeUserCode(c.req.query("code") ?? "");
  const code = displayUserCode(raw);
  const session = pageSession(c.req.raw.headers, st);
  if (session === null || session.scope !== "full") {
    const next = raw === "" ? "/device" : `/device?code=${code}`;
    return new Response(null, {
      status: 303,
      headers: { location: `/login?next=${formEncode(next)}` },
    });
  }
  if (raw === "") return page(st, 200, "device", "Approve a device", "", LOOKUP);
  const t = now(st);
  const p = pendingDeviceCode(st.db, raw, t);
  const username = accountById(st.db, session.account_id)?.username ?? "";
  if (p === null) {
    return page(
      st,
      404,
      "device",
      "Approve a device",
      "",
      `<p>The code <b>${esc(code)}</b> is unknown, expired or already used. Start the login in the terminal again.</p>${LOOKUP}`,
    );
  }
  const minutesLeft = Math.max(Math.trunc((p.expires_at - t) / 60_000), 0);
  const [what, kind, place] =
    p.kind === "desktop"
      ? ["The desktop app", "Desktop app", "app"]
      : ["A device", "Command line", "terminal"];
  return page(
    st,
    200,
    "device",
    "Approve a device",
    ` data-code="${esc(code)}"`,
    `<p>${what} asks to sign in as <b>${esc(username)}</b>. Approve only if you started ` +
      `it and the ${place} shows the same code.</p>` +
      `<dl><dt>Code</dt><dd><b>${esc(code)}</b></dd><dt>Device</dt><dd>${esc(p.device_name)}</dd>` +
      `<dt>Kind</dt><dd>${kind}</dd>` +
      `<dt>Client</dt><dd>${esc(p.client)}</dd><dt>Asked</dt><dd>${esc(rfc3339(p.created_at))}</dd>` +
      `<dt>Expires</dt><dd>in ${minutesLeft} min</dd></dl>` +
      '<form id="form"><button type="submit">Approve</button>' +
      '<button type="button" id="deny" class="ghost">Deny</button></form>',
  );
}
