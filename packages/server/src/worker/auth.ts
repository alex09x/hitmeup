/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Machine authentication (hitmeup-server auth/worker.rs), deliberately
// separate from people and project agents: a live machine session bound to
// an enabled account and an enrolled worker.

import { ApiError } from "@hitmeup/proto";
import type { Hash } from "@hitmeup/store";
import { resolveWorkerSession } from "@hitmeup/store/src/server/workers.ts";
import { hash } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";

export interface WorkerCaller {
  /** Enrolled machine. */
  worker_id: string;
  /** Owning account. */
  account_id: string;
  token_hash: Hash;
}

/** The machine behind `Authorization: Bearer hmu_w_…`. */
export function workerCaller(headers: Headers, st: AppState): WorkerCaller {
  const raw = headers.get("authorization");
  if (raw === null) throw ApiError.authRequired();
  const token = raw.startsWith("Bearer ") ? raw.slice("Bearer ".length).trim() : "";
  if (!token.startsWith("hmu_w_")) throw ApiError.authInvalid();
  const token_hash = hash(token);
  const found = resolveWorkerSession(st.db, token_hash, stNow(st));
  if (found === null) throw ApiError.authInvalid();
  return { ...found, token_hash };
}

/** This exact credential again, before a delayed action. */
export function workerLive(st: AppState, who: WorkerCaller): boolean {
  const found = resolveWorkerSession(st.db, who.token_hash, stNow(st));
  return found !== null && found.worker_id === who.worker_id && found.account_id === who.account_id;
}

/** `auth.invalid` unless the machine's session is still live. */
export function live(st: AppState, who: WorkerCaller): void {
  if (!workerLive(st, who)) throw ApiError.authInvalid();
}
