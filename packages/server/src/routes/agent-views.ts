/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// JSON views of agents, their devices and sessions (hitmeup-server
// routes/agent_views.rs), and the agent lookup the agent routes share.

import { ApiError } from "@hitmeup/proto";
import type { AgentSession } from "@hitmeup/store/src/project/agent-sessions.ts";
import { agentOwner, capabilities, skills, wakeFrom } from "@hitmeup/store/src/project/agents.ts";
import type { AgentDevice } from "@hitmeup/store/src/project/enroll.ts";
import {
  type Principal,
  principal,
  principalByAccount,
} from "@hitmeup/store/src/project/principals.ts";
import { internal } from "../errors.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { runtimeView } from "./agent-runtime.ts";
import { findMember } from "./projects.ts";

type Json = Record<string, unknown>;

/** An agent of this project by id or name; humans are "not found". */
export function findAgent(ip: InProject, key: string): Principal {
  const p = findMember(ip, key);
  if (p.kind === "human") throw ApiError.addressNotFound(`agent ${key}`);
  return p;
}

/** Whether the caller (a person) owns `agent`. */
export function isOwner(ip: InProject, agent: Principal): boolean {
  const o = agentOwner(ip.db, agent.id);
  return ip.me.kind === "human" && o !== null && ip.me.account_id === o.owner_account_id;
}

/** `scope.forbidden` unless `ok`. */
export function require(ok: boolean): void {
  if (!ok) throw ApiError.scopeForbidden();
}

/** An agent with its owner (as the owner's principal here), skills, wake policy and pause state. */
export function agentView(ip: InProject, agentId: string, now: number): Json {
  const a = principal(ip.db, agentId);
  if (a === null) throw internal("agent vanished");
  const o = agentOwner(ip.db, agentId);
  const op = o === null ? null : principalByAccount(ip.db, o.owner_account_id);
  const owner = op === null ? null : { id: op.id, name: op.name };
  return {
    id: a.id,
    name: a.name,
    kind: a.kind,
    role: a.role,
    roles: a.roles,
    about: a.about,
    skills: skills(ip.db, agentId),
    wake_from: wakeFrom(ip.db, agentId),
    capabilities: capabilities(ip.db, agentId),
    can_manage: ip.me.kind === "human" && (isAdmin(ip.me) || owner?.id === ip.me.id),
    owner,
    paused: a.paused_at !== null,
    created_at: rfc3339(a.created_at),
    // How it runs, as its runner last said.
    runtime: runtimeView(ip, agentId, owner?.id ?? null, now),
  };
}

/** An enrolled device (never its key, only the fingerprint). */
export const deviceView = (d: AgentDevice): Json => ({
  id: d.id,
  agent_id: d.agent_id,
  name: d.name,
  fingerprint: d.fingerprint,
  store: d.store,
  created_at: rfc3339(d.created_at),
  last_seen_at: d.last_seen_at === null ? null : rfc3339(d.last_seen_at),
  revoked_at: d.revoked_at === null ? null : rfc3339(d.revoked_at),
});

const parsed = (j: string | null): unknown => {
  if (j === null) return null;
  try {
    return JSON.parse(j);
  } catch {
    return null;
  }
};

/** A session; `scope` null means the agent's full rights. */
export const sessionView = (s: AgentSession): Json => ({
  id: s.id,
  agent_id: s.agent_id,
  device_id: s.device_id,
  alias: s.alias,
  label: s.label,
  binding: parsed(s.binding),
  scope: parsed(s.scope),
  generation: s.generation,
  started_at: rfc3339(s.started_at),
  expires_at: rfc3339(s.token_expires_at),
});
