/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One webhook delivery attempt (hitmeup-server webhook_send.rs): checked
// against the egress policy, connected only to the checked addresses, signed
// at the moment it is sent, and classified (deliver.ts has the rules).

import { createHmac } from "node:crypto";
import type { Webhook } from "@hitmeup/store/src/project/webhooks.ts";
import { type Denied, type Resolved, resolve } from "../egress.ts";
import { type Answer, postPinned, statusText } from "../egress-client.ts";
import { type AppState, now } from "../state.ts";

/** The longest pause between retries. */
export const MAX_BACKOFF_MS = 600_000;
/** How long one attempt may take. */
const TIMEOUT_MS = 10_000;

/** The `Hmu-Signature` value for `body` sent at `ts` (unix seconds): `v1=<hex HMAC-SHA256(secret, "<ts>.<body>")>`. */
export function signature(secret: string, ts: number, body: Uint8Array | string): string {
  return `v1=${createHmac("sha256", secret).update(`${ts}.`).update(body).digest("hex")}`;
}

/** What one delivery attempt came to. */
export type Outcome =
  | { kind: "delivered" }
  | { kind: "retry"; afterMs: number | null; why: string }
  | { kind: "pause"; why: string }
  | { kind: "dead"; why: string };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An HTTP-date (RFC 9110 §5.6.7: IMF-fixdate, RFC 850 or asctime) as unix ms, or null. */
export function httpDate(v: string): number | null {
  const imf = /^[A-Za-z]{3}, (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(v);
  const rfc850 = /^[A-Za-z]+, (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(v);
  const asctime = /^[A-Za-z]{3} ([A-Za-z]{3}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(v);
  // Year, month name, day, hours, minutes, seconds.
  let p: (string | undefined)[];
  if (imf !== null) p = [imf[3], imf[2], imf[1], imf[4], imf[5], imf[6]];
  else if (rfc850 !== null) {
    // Two-digit years: 70-99 are 19xx, the rest 20xx (as the httpdate crate).
    const yy = Number(rfc850[3]);
    p = [
      String(yy < 70 ? 2000 + yy : 1900 + yy),
      rfc850[2],
      rfc850[1],
      rfc850[4],
      rfc850[5],
      rfc850[6],
    ];
  } else if (asctime !== null) {
    p = [asctime[6], asctime[1], asctime[2], asctime[3], asctime[4], asctime[5]];
  } else return null;
  const m = MONTHS.indexOf(p[1] ?? "");
  if (m < 0) return null;
  const n = (i: number) => Number((p[i] ?? "").trim());
  return Date.UTC(n(0), m, n(2), n(3), n(4), n(5));
}

/** A `Retry-After` value as a delay in ms from `nowMs`, clamped to [0, the longest backoff]; null if it is neither seconds nor a date. */
export function retryAfter(v: string, nowMs: number): number | null {
  const t = v.trim();
  let ms: number;
  if (/^[+-]?\d+$/.test(t)) ms = Number(t) * 1000;
  else {
    const at = httpDate(t);
    if (at === null) return null;
    ms = at - nowMs;
  }
  return Math.min(Math.max(ms, 0), MAX_BACKOFF_MS);
}

/** One attempt to deliver `body` for `w`. */
export async function post(st: AppState, w: Webhook, body: string): Promise<Outcome> {
  const retry = (why: string): Outcome => ({ kind: "retry", afterMs: null, why });
  let to: Resolved;
  try {
    to = await resolve(st.egress, w.url);
  } catch (e) {
    const d = e as Denied;
    if (d.refused === true) return { kind: "pause", why: d.why };
    return retry(typeof d.why === "string" ? d.why : String(e));
  }
  const ts = Math.floor(now(st) / 1000);
  let a: Answer;
  try {
    a = await postPinned(
      w.url,
      to,
      {
        "content-type": "application/json",
        "hmu-webhook-id": w.id,
        "hmu-event": "message.created",
        "hmu-timestamp": String(ts),
        "hmu-signature": signature(w.secret, ts, body),
      },
      body,
      TIMEOUT_MS,
      0,
    );
  } catch (e) {
    return retry(`cannot reach the webhook: ${e instanceof Error ? e.message : String(e)}`);
  }
  const s = a.status;
  if (s >= 200 && s <= 299) return { kind: "delivered" };
  const shown = statusText(s);
  if ((s >= 300 && s <= 399) || s === 401 || s === 403) {
    return {
      kind: "pause",
      why: `the webhook answered ${shown}; paused until an admin resumes it`,
    };
  }
  if (s === 408 || s === 425 || s === 429 || (s >= 500 && s <= 599)) {
    const ra = a.headers["retry-after"];
    const after = typeof ra === "string" ? retryAfter(ra, now(st)) : null;
    return { kind: "retry", afterMs: after, why: `the webhook answered ${shown}` };
  }
  return {
    kind: "dead",
    why: `the webhook answered ${shown}, a permanent refusal; stopped until an admin resumes it`,
  };
}
