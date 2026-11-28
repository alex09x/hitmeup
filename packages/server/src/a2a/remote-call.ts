/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Calls to remote A2A agents (hitmeup-server a2a/remote_call.rs), always
// through the egress policy (checked addresses, no proxy, no redirects,
// 30 s): a card read, and JSON-RPC 2.0 calls with `A2A-Version: 1.0` and the
// remote's bearer token. Every answer is read within a byte limit, and a
// JSON-RPC answer must be 2.0, echo this call's own id, and hold exactly a
// result or an error. A failure is either worth retrying (no answer, a
// 408/425/429/5xx, a server error) after the remote's `Retry-After`
// (seconds or an HTTP-date), or permanent.

import { ulid } from "@hitmeup/proto";
import { type Denied, type Egress, type Resolved, resolve } from "../egress.ts";
import { type Fetched, requestPinned } from "../egress-client.ts";
import { retryAfter } from "../webhooks/send.ts";
import { errorCode } from "./codec.ts";

/** The most bytes of a card read. */
export const CARD_MAX = 1024 * 1024;
/** The most bytes of a JSON-RPC answer (a task with inline files). */
export const ANSWER_MAX = 24 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/** Why a call failed: try again (after `after_ms` if the remote said), or don't. */
export type Failed =
  | { retry: true; why: string; after_ms: number | null }
  | { retry: false; why: string };

const retry = (why: string, after_ms: number | null = null): Failed => ({
  retry: true,
  why,
  after_ms,
});
const permanent = (why: string): Failed => ({ retry: false, why });

/** Whether `v` is a Failed. */
export const isFailed = (v: unknown): v is Failed =>
  v !== null && typeof v === "object" && "retry" in v && "why" in v;

async function target(egress: Egress, url: string): Promise<Resolved> {
  try {
    return await resolve(egress, url);
  } catch (e) {
    const d = e as Denied;
    throw d.refused ? permanent(d.why) : retry(d.why ?? String(e));
  }
}

/** The remote's Retry-After as a delay in ms (seconds or an HTTP-date), at least a second. */
function after(r: Fetched, now: number): number | null {
  const v = r.headers["retry-after"];
  if (typeof v !== "string") return null;
  const ms = retryAfter(v, now);
  return ms === null ? null : Math.max(ms, 1000);
}

/** Whether an HTTP status is worth retrying. */
const transient = (s: number) => s === 408 || s === 425 || s === 429 || s >= 500;

async function send(
  egress: Egress,
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  body: string | null,
  cap: number,
): Promise<Fetched> {
  const to = await target(egress, url);
  let r: Fetched;
  try {
    r = await requestPinned(method, url, to, headers, body, TIMEOUT_MS, cap);
  } catch (e) {
    throw retry(e instanceof Error ? e.message : String(e));
  }
  const declared = Number(r.headers["content-length"] ?? Number.NaN);
  if (r.too_large || (Number.isFinite(declared) && declared > cap)) {
    throw permanent(`an answer of more than ${cap} bytes`);
  }
  return r;
}

const bearer = (token: string | null): Record<string, string> =>
  token === null ? {} : { authorization: `Bearer ${token}` };

/** The JSON at `url` (a card), with `token` if any. */
export async function getJson(
  egress: Egress,
  url: string,
  token: string | null,
  now: number,
): Promise<unknown> {
  const r = await send(egress, "GET", url, bearer(token), null, CARD_MAX);
  if (r.status < 200 || r.status > 299) {
    const why = `HTTP ${r.status}`;
    throw transient(r.status) ? retry(why, after(r, now)) : permanent(why);
  }
  try {
    return JSON.parse(Buffer.from(r.bytes).toString("utf8"));
  } catch (e) {
    throw permanent(`not JSON: ${(e as Error).message}`);
  }
}

/** JSON-RPC `method` with `params` at `endpoint` (with `token`): its result. */
export async function call(
  egress: Egress,
  [endpoint, token]: [string, string | null],
  method: string,
  params: unknown,
  now: number,
): Promise<unknown> {
  const id = ulid();
  const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const headers = { "content-type": "application/json", "A2A-Version": "1.0", ...bearer(token) };
  const r = await send(egress, "POST", endpoint, headers, body, ANSWER_MAX);
  const wait = after(r, now);
  if (transient(r.status)) throw retry(`HTTP ${r.status}`, wait);
  const ok = r.status >= 200 && r.status <= 299;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(Buffer.from(r.bytes).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw ok ? retry("an answer that is not JSON") : permanent(`HTTP ${r.status}`);
  }
  // This call's answer, and only one kind of it.
  const result = v?.result ?? null;
  const error = (v?.error ?? null) as Record<string, unknown> | null;
  if (
    v === null ||
    typeof v !== "object" ||
    v.jsonrpc !== "2.0" ||
    v.id !== id ||
    (result === null) === (error === null)
  ) {
    throw retry("an answer that is not this call's JSON-RPC 2.0 answer");
  }
  if (error !== null) {
    const msg = typeof error.message === "string" ? error.message : "refused";
    const why = `${msg} (${JSON.stringify(error.code ?? null)})`;
    throw error.code === errorCode.INTERNAL_ERROR ? retry(why, wait) : permanent(why);
  }
  if (!ok) throw permanent(`HTTP ${r.status}`);
  return result;
}

/** Whether `url` is on the origin of `endpoint` (scheme, host and port): only there does the remote's token go. */
export function sameOrigin(url: string, endpoint: string): boolean {
  try {
    return new URL(url).origin === new URL(endpoint).origin;
  } catch {
    return false;
  }
}
