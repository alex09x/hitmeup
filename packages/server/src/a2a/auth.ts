/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Who calls the A2A gateway (hitmeup-server a2a/auth.rs): a peer's
// credential (`hmu_x_<project>_…`), for ONE exposed agent, checked again on
// every call before anything is served: the project's file (the credential,
// its issuer's right to issue, the exposure by the agent's current owner,
// the agent) and server.db (the issuer's and the owner's accounts still
// enabled). Any failure is the same answer as a wrong credential.

import { ApiError, parseToken } from "@hitmeup/proto";
import { type A2aCaller, a2aCaller } from "@hitmeup/store/src/project/a2a.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { type Project, project as projectById } from "@hitmeup/store/src/server/projects.ts";
import { getProjectDb } from "../projects.ts";
import { hash } from "../secret.ts";
import { type AppState, now } from "../state.ts";

/** A live call: the project, its database, the peer and its credential's hash (checked again inside a send). */
export interface Call {
  project: Project;
  db: ProjectDb;
  caller: A2aCaller;
  hash: Uint8Array;
}

/** The refusal of a credential (HTTP 401). */
export const refused = () =>
  ApiError.authInvalid().withHint("Use a live A2A credential for an agent exposed to it.");

/** Whether `e` is the refusal of a credential, not a fault. */
export const isRefusal = (e: unknown) => e instanceof ApiError && e.code === "auth.invalid";

function enabled(st: AppState, caller: A2aCaller): boolean {
  const on = (acc: string) => {
    const a = accountById(st.db, acc);
    return a !== null && a.disabled_at === null;
  };
  return on(caller.issuer_account) && on(caller.owner_account);
}

/** The live call of `token` to agent `agentId` of project `projectId`; throws the refusal for a wrong credential. */
export function call(st: AppState, projectId: string, agentId: string, token: string): Call {
  const parsed = parseToken(token);
  if (parsed?.kind !== "a2a" || parsed.projectId !== projectId) throw refused();
  const p = projectById(st.db, projectId);
  if (p === null || p.id !== projectId) throw refused();
  const db = getProjectDb(st.projects, p.id);
  const h = hash(token);
  const caller = a2aCaller(db, h, agentId, now(st));
  if (caller === null || !enabled(st, caller)) throw refused();
  return { project: p, db, caller, hash: h };
}

/** The call's liveness again, now: before any work that may have waited, and before a payload is handed out. */
export function recheck(st: AppState, c: Call, agentId: string): void {
  const caller = a2aCaller(c.db, c.hash, agentId, now(st));
  if (caller === null || caller.peer_id !== c.caller.peer_id || !enabled(st, caller))
    throw refused();
}

/** The bearer credential of a request, or "". */
export function bearerOf(headers: Headers): string {
  const v = headers.get("authorization");
  return v?.startsWith("Bearer ") ? v.slice(7).trim() : "";
}
