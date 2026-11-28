/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Actor (hitmeup-server auth/actor.rs and auth/managed.rs): whoever may
// take part in a project's conversations: a person (CLI token or browser
// session), an agent (session token) or a service (service token). Agent
// and service tokens name their project (`hmu_a_<pid>_…`, `hmu_s_<pid>_…`)
// and act only there. A device of a worker team counts only while its
// machine, its grant and its owner's seat hold.

import { ApiError, parseToken } from "@hitmeup/proto";
import type { Hash, ServerDb } from "@hitmeup/store";
import {
  type AgentSession,
  serviceByToken,
  sessionByToken,
} from "@hitmeup/store/src/project/agent-sessions.ts";
import { agentOwner } from "@hitmeup/store/src/project/agents.ts";
import { type AgentDevice, agentDevice } from "@hitmeup/store/src/project/enroll.ts";
import { now as dbNow, type ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { touchSession } from "@hitmeup/store/src/project/lease-ops.ts";
import { principal, principalByAccount } from "@hitmeup/store/src/project/principals.ts";
import { retireManagedDevice, workerDeviceOwner } from "@hitmeup/store/src/project/worker-team.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { listMemberships, membership, project } from "@hitmeup/store/src/server/projects.ts";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import { type AccountCaller, accountCaller, isLive as accountLive } from "./auth.ts";
import { getProjectDb, type InProject, isAdmin, type Projects, resolve } from "./projects.ts";
import { hash } from "./secret.ts";
import { type AppState, now } from "./state.ts";

/** An agent or service acting with its token. */
export interface AgentCaller {
  project_id: string;
  agent_id: string;
  /** The session (agents); null for a service token. */
  session_id: string | null;
  /** The scope (services, or a narrowed session). */
  scope: string[] | null;
  /** Hash of the token, to check it again. */
  token_hash: Hash;
}

/** A person, an agent or a service. */
export type Actor =
  | { kind: "account"; account: AccountCaller }
  | { kind: "agent"; agent: AgentCaller };

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether a worker team's device still counts; a device that does not is retired here. */
export function deviceLive(
  server: ServerDb,
  db: ProjectDb,
  device: AgentDevice,
  at: number,
): boolean {
  const owner = workerDeviceOwner(db, device.id);
  if (owner === null) return true;
  const machine = worker(server, owner.worker_id);
  const human = principalByAccount(db, owner.owner_account_id);
  const agentOwnerNow = agentOwner(db, device.agent_id);
  const account = accountById(server, owner.owner_account_id);
  const binding = membership(server, owner.owner_account_id, db.projectId);
  const live =
    owner.retired_at === null &&
    owner.current_grant !== null &&
    owner.current_grant.agent_id === device.agent_id &&
    owner.current_grant.device_id === device.id &&
    machine !== null &&
    machine.revoked_at === null &&
    machine.account_id === owner.owner_account_id &&
    sameBytes(machine.public_key, device.public_key) &&
    account !== null &&
    account.disabled_at === null &&
    human !== null &&
    human.kind === "human" &&
    isAdmin(human) &&
    human.removed_at === null &&
    human.paused_at === null &&
    binding !== null &&
    binding.principal_id === human.id &&
    agentOwnerNow !== null &&
    agentOwnerNow.owner_account_id === owner.owner_account_id;
  if (!live) retireManagedDevice(db, device.id, at);
  return live;
}

/** Whether `session`'s device is the agent's and still counts. */
export function sessionLive(
  server: ServerDb,
  db: ProjectDb,
  session: AgentSession,
  at: number,
): boolean {
  const device = agentDevice(db, session.device_id);
  return (
    device !== null && device.agent_id === session.agent_id && deviceLive(server, db, device, at)
  );
}

/** Whether the agent's owner still has an enabled server account (the project side is checked by the store). */
function ownerEnabled(server: ServerDb, db: ProjectDb, agentId: string): boolean {
  const owner = agentOwner(db, agentId);
  if (owner === null) return false;
  const a = accountById(server, owner.owner_account_id);
  return a !== null && a.disabled_at === null;
}

/** A stored scope that doesn't parse grants nothing (fail closed). */
function scopeOf(s: string): string[] {
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : [];
  } catch {
    return [];
  }
}

/** Resolve an agent or service token; null when it isn't live. */
function agentCaller(
  server: ServerDb,
  ps: Projects,
  token: string,
  at: number,
): AgentCaller | null {
  const parsed = parseToken(token);
  if (parsed === undefined) return null;
  const pid = parsed.projectId;
  if (project(server, pid)?.id !== pid) return null;
  const db = getProjectDb(ps, pid);
  const tokenHash = hash(token);
  let found: AgentCaller | null = null;
  if (parsed.kind === "session") {
    const s = sessionByToken(db, tokenHash, at);
    if (s !== null) {
      if (!sessionLive(server, db, s, at)) return null;
      // Activity keeps thread affinity with this run (leases).
      touchSession(db, s.id, at);
      const scope = s.scope === null ? null : scopeOf(s.scope);
      found = {
        project_id: pid,
        agent_id: s.agent_id,
        session_id: s.id,
        scope,
        token_hash: tokenHash,
      };
    }
  } else if (parsed.kind === "service") {
    const g = serviceByToken(db, tokenHash);
    if (g !== null) {
      found = {
        project_id: pid,
        agent_id: g.agent_id,
        session_id: null,
        scope: scopeOf(g.scope),
        token_hash: tokenHash,
      };
    }
  }
  // An A2A credential acts only at the A2A gateway; challenges and invites never act.
  return found !== null && ownerEnabled(server, db, found.agent_id) ? found : null;
}

/** The actor of a request: an agent or service by its prefixed token, else a person. */
export function actor(headers: Headers, st: AppState): Actor {
  const raw = headers.get("authorization");
  const token = raw?.startsWith("Bearer ") ? raw.slice("Bearer ".length).trim() : null;
  if (token !== null && parseToken(token) !== undefined) {
    const found = agentCaller(st.db, st.projects, token, now(st));
    if (found === null) {
      throw ApiError.authInvalid().withHint(
        "Sign in again: `hmu session start` renews the agent's session.",
      );
    }
    return { kind: "agent", agent: found };
  }
  return { kind: "account", account: accountCaller(headers, st) };
}

/** Whether the actor's credential still holds. */
export function actorLive(st: AppState, a: Actor, at: number): boolean {
  if (a.kind === "account") return accountLive(st, a.account);
  const g = a.agent;
  const db = getProjectDb(st.projects, g.project_id);
  let token: boolean;
  if (g.session_id !== null) {
    const s = sessionByToken(db, g.token_hash, at);
    token =
      s !== null &&
      s.id === g.session_id &&
      s.agent_id === g.agent_id &&
      sessionLive(st.db, db, s, at);
  } else {
    token = serviceByToken(db, g.token_hash)?.agent_id === g.agent_id;
  }
  return token && ownerEnabled(st.db, db, g.agent_id);
}

/** The projects the actor belongs to (ids). */
export const actorProjects = (st: AppState, a: Actor) =>
  a.kind === "account"
    ? listMemberships(st.db, a.account.account_id).map((m) => m.project_id)
    : [a.agent.project_id];

/** The actor in project `p` (an id or a name); `address.not_found` when it isn't a member. */
export function resolveActor(st: AppState, a: Actor, p: string): InProject {
  if (a.kind === "account") return resolve(st.db, st.projects, a.account.account_id, p);
  const g = a.agent;
  const missing = () => ApiError.addressNotFound(`project ${p}`);
  const found = project(st.db, p);
  if (found === null || found.id !== g.project_id) throw missing();
  const db = getProjectDb(st.projects, found.id);
  if (!actorLive(st, a, dbNow(db))) throw ApiError.authInvalid();
  const me = principal(db, g.agent_id);
  if (me === null || me.removed_at !== null) throw missing();
  if (g.session_id !== null) {
    const session = sessionByToken(db, g.token_hash, dbNow(db));
    if (session === null) throw ApiError.authInvalid();
    const owner = workerDeviceOwner(db, session.device_id);
    if (owner !== null) {
      // A worker team's session acts in its one role only.
      const grant = owner.current_grant;
      if (grant === null || grant.agent_id !== me.id) throw ApiError.authInvalid();
      me.roles = me.roles.filter((r) => r === grant.role);
      me.role = "member";
      me.audit = false;
    }
  }
  return { project: found, db, me, session_id: g.session_id, scope: g.scope };
}

/** Like `resolveActor`, but "not a member any more" is null. */
export function resolveActorMember(st: AppState, a: Actor, p: string): InProject | null {
  try {
    return resolveActor(st, a, p);
  } catch (e) {
    if (e instanceof ApiError && e.code === "address.not_found") return null;
    throw e;
  }
}

/** A stable key for per-actor limits and logs. */
export const actorKey = (a: Actor) =>
  a.kind === "account" ? `account:${a.account.account_id}` : `agent:${a.agent.agent_id}`;
