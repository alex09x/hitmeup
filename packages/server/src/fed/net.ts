/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Signed server-to-server calls (hitmeup-server fed/net.rs): the client
// side (sign and POST JSON) and the handler side (check a request against a
// key ring). The target URI a receiver checks is its own public URL plus the
// request path, so a request signed for another server never verifies here.
//
// Peer URLs follow the shared origin rule (https, or http on loopback; no
// credentials or path), every outgoing call obeys the server owner's egress
// policy, and redirects are never followed. Nonces are spent in server.db,
// so a restart forgets none.

import { ApiError, ENVELOPE_BYTES, parseOrigin, ulid } from "@hitmeup/proto";
import { spendFedNonce } from "@hitmeup/store/src/server/fed-nonces.ts";
import { type Denied, type Egress, resolve } from "../egress.ts";
import { postPinned, statusText } from "../egress-client.ts";
import { type AppState, now } from "../state.ts";
import { canonicalId } from "./keys.ts";
import { type SigError, SigRefused, sign, sigText, type Verified, verify } from "./sig.ts";

/** How long a signature is valid, seconds. */
const WINDOW_S = 60;
/** How long a call may take. */
const TIMEOUT_MS = 30_000;
/** The largest federation request body: one message's envelope. */
export const MAX_BODY = ENVELOPE_BYTES;

/** A peer's base URL as an origin; throws the reason when it is not one. */
export const peerOrigin = (raw: string) => parseOrigin(raw);

/** What a signed call got back: the JSON answer and what our request carried. */
export interface Posted {
  answer: unknown;
  nonce: string;
  digest: string;
}

/** Why a signed call failed, and how long the peer asked us to wait. */
export class Failed extends Error {
  constructor(
    readonly why: string,
    readonly retryAfterS: number | null = null,
  ) {
    super(why);
  }
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * POST `body` to `base` + `/fed/v1/{project}/{what}`, signed with (`keyId`,
 * `seed`); the JSON answer, or a Failed (with the wait the peer asked for).
 * The SERVER owner's egress policy decides where it may go, and the project
 * id must be canonical (a safe path segment).
 */
export async function postSigned(
  egress: Egress,
  base: string,
  project: string,
  what: string,
  body: unknown,
  keyId: string,
  seed: Uint8Array,
  nowMs: number,
): Promise<Posted> {
  let origin: string;
  try {
    origin = peerOrigin(base);
  } catch (e) {
    throw new Failed(reason(e));
  }
  if (!canonicalId(project)) throw new Failed(`${JSON.stringify(project)} is not a project id`);
  const url = `${origin}/fed/v1/${project}/${what}`;
  let to: Awaited<ReturnType<typeof resolve>>;
  try {
    to = await resolve(egress, url);
  } catch (e) {
    throw new Failed((e as Denied).why ?? reason(e));
  }
  const bytes = JSON.stringify(body);
  const nonce = ulid();
  const headers = sign(
    { method: "POST", uri: url, body: bytes },
    keyId,
    seed,
    Math.floor(nowMs / 1000),
    WINDOW_S,
    nonce,
  );
  let a: Awaited<ReturnType<typeof postPinned>>;
  try {
    a = await postPinned(
      url,
      to,
      { "content-type": "application/json", ...headers },
      bytes,
      TIMEOUT_MS,
    );
  } catch (e) {
    throw new Failed(`cannot reach ${origin}: ${reason(e)}`);
  }
  let v: { error?: { message?: unknown; retry_after_s?: unknown } } | null = null;
  try {
    v = JSON.parse(a.text);
  } catch {
    v = null;
  }
  if (a.status >= 200 && a.status <= 299)
    return { answer: v, nonce, digest: headers["content-digest"] };
  const ra = a.headers["retry-after"];
  const headerWait = typeof ra === "string" && /^\d+$/.test(ra.trim()) ? Number(ra.trim()) : null;
  const bodyWait = typeof v?.error?.retry_after_s === "number" ? v.error.retry_after_s : null;
  const message = typeof v?.error?.message === "string" ? v.error.message : "no details";
  throw new Failed(
    `${origin} answered ${statusText(a.status)}: ${message}`,
    headerWait ?? bodyWait,
  );
}

/** How a refused signature is answered: a storage failure is ours (server.internal, retryable); anything else is the caller's (401). */
export function refusal(e: SigError): ApiError {
  if (e.kind === "storage") {
    return new ApiError("server.internal", `Federation request not checked: ${e.why}.`)
      .retryAfter(5)
      .withHint("Try again shortly.");
  }
  return new ApiError("auth.invalid", `Federation signature refused: ${sigText(e)}.`).withHint(
    "The calling server signs with its project key, pinned when the link was made.",
  );
}

/** Check a signed request to `path` (path and query, as received) with `keyring`, and spend its nonce; what it carried. */
export function check(
  st: AppState,
  path: string,
  headers: Headers,
  body: Uint8Array | string,
  keyring: (id: string) => Uint8Array | null,
): Verified {
  const uri = `${st.config.public_url.replace(/\/+$/, "")}${path}`;
  try {
    return verify(
      "POST",
      uri,
      body,
      (n) => headers.get(n),
      Math.floor(now(st) / 1000),
      (key, expires, at) => spendFedNonce(st.db, key, expires, at),
      keyring,
    );
  } catch (e) {
    if (e instanceof SigRefused) throw refusal(e.sig);
    throw e;
  }
}
