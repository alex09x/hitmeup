/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `Idempotency-Key` on non-secret writes (hitmeup-server idem.rs). The
// record is written by the store in the same transaction as the mutation;
// this module parses the header, digests the request, and renders replays.

import { canonicalJson } from "@hitmeup/proto";
import type { OpRecord } from "@hitmeup/store/src/ops.ts";
import { invalid } from "./errors.ts";
import { hash } from "./secret.ts";

/** Records live 24 hours. */
export const TTL_MS = 24 * 60 * 60 * 1000;

/** A parsed key and the SHA-256 of the canonical JSON of the request (keys sorted). */
export interface IdemKey {
  key: string;
  digest: Uint8Array;
}

/** The key from `Idempotency-Key`, if sent; `request` is digested in its canonical form. */
export function idemKey(headers: Headers, request: unknown): IdemKey | null {
  const key = headers.get("idempotency-key");
  if (key === null) return null;
  if (key.length < 1 || key.length > 128 || !/^[\x21-\x7e]+$/.test(key)) {
    throw invalid("`Idempotency-Key` must be 1-128 printable ASCII characters.");
  }
  return { key, digest: hash(canonicalJson(request)) };
}

/** The store record for `principal` at `endpoint` with this reply. */
export const opRecord = (
  k: IdemKey,
  principal: string,
  endpoint: string,
  status: number,
  response: string,
  now: number,
): OpRecord => ({
  principal,
  endpoint,
  key: k.key,
  digest: k.digest,
  status,
  response,
  expires_at: now + TTL_MS,
});

/** A JSON reply with a status: the original one, or its replay. */
export function reply(status: number, body: string): Response {
  let text = "null";
  try {
    text = JSON.stringify(JSON.parse(body));
  } catch {}
  const ok = Number.isInteger(status) && status >= 200 && status <= 599;
  return new Response(text, {
    status: ok ? status : 200,
    headers: { "content-type": "application/json" },
  });
}
