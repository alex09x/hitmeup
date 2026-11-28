/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Signed answers between linked projects (hitmeup-server
// fed/replica_seats.rs owner_answer and routes/fed_dm.rs signed): a
// receiver signs its answer for exactly the request it answers; a caller
// accepts only an answer signed with a key it pinned for the peer.

import { canonicalJson } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { current } from "./keys.ts";
import { parseKeys } from "./link-code.ts";
import type { Posted } from "./net.ts";
import { SigRefused, signAnswer, type Verified, verifyAnswer } from "./sig.ts";

/** `answer` (as serde_json writes it) signed for the request `ver`: the body to send. */
export function signedAnswer(db: ProjectDb, ver: Verified, answer: unknown, now: number) {
  const text = canonicalJson(answer);
  const [keyId, seed] = current(db, now);
  return { answer: text, key_id: keyId, signature: signAnswer(ver, text, seed) };
}

/** The peer's answer to our signed call `posted`, verified against `peerKeys` (the link's pinned keys JSON): its JSON. Throws the reason. */
export function ownerAnswer(posted: Posted, peerKeys: string): Record<string, unknown> {
  let pinnedRaw: unknown = null;
  try {
    pinnedRaw = JSON.parse(peerKeys);
  } catch {
    pinnedRaw = null;
  }
  const pinned = parseKeys(pinnedRaw);
  const a = (posted.answer ?? {}) as { answer?: unknown; signature?: unknown; key_id?: unknown };
  if (typeof a.answer !== "string") throw new Error("no signed answer");
  if (typeof a.signature !== "string") throw new Error("no signature");
  const kid = typeof a.key_id === "string" ? a.key_id : "";
  const vk = pinned.find(([k]) => k === kid)?.[1];
  if (vk === undefined) throw new Error("the answer is signed with a key not pinned for the owner");
  try {
    verifyAnswer(posted.nonce, posted.digest, a.answer, a.signature, vk);
  } catch (e) {
    if (e instanceof SigRefused) throw new Error("the answer is not the owner's for this request");
    throw e;
  }
  try {
    return JSON.parse(a.answer);
  } catch {
    throw new Error("the answer is not JSON");
  }
}
