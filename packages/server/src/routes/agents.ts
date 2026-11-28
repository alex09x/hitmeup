/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Managing agents (hitmeup-server routes/agents.rs and agents/devices.rs):
// `POST /v1/projects/{p}/agents`, `GET`/`PATCH …/agents/{a}`, enrollment
// codes, devices, pause/resume and service tokens.
//
// Rights: any human member creates agents and owns them. The owner issues
// enrollment codes and service tokens and edits the profile; the owner or a
// project admin lists and revokes devices and pauses or resumes. Roles are
// changed by admins.

import { ApiError, canonicalJson, makeToken, parseName, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { createAgentOnce, editAgent } from "@hitmeup/store/src/project/agent-admin.ts";
import { issueServiceToken } from "@hitmeup/store/src/project/agent-sessions.ts";
import {
  type AgentUpdate,
  CAPABILITIES,
  DEFAULT_CAPABILITIES,
  setAgentPaused,
} from "@hitmeup/store/src/project/agents.ts";
import {
  agentDevices,
  issueEnrollmentCode,
  revokeAgentDevice,
} from "@hitmeup/store/src/project/enroll.ts";
import type { Principal } from "@hitmeup/store/src/project/principals.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { credentialsChanged, notify } from "../hub.ts";
import { idemKey, opRecord, reply } from "../idem.ts";
import { canonical, display } from "../messaging/scope.ts";
import { isAdmin } from "../projects.ts";
import { displayUserCode, hash, newSecret, newUserCode, rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { maintain, reviewRoster } from "../work/queue.ts";
import { agentView, deviceView, findAgent, isOwner, require } from "./agent-views.ts";
import { inProject } from "./projects.ts";

/** Enrollment codes live this long. */
const CODE_TTL_MS = 10 * 60 * 1000;

/** Each of `list` as a name, or `request.invalid` naming the field. */
function names(list: readonly string[], what: string): string[] {
  return list.map((s) => {
    try {
      return parseName(s);
    } catch {
      throw invalid(`\`${what}\`: ${JSON.stringify(s)} is not a valid name.`);
    }
  });
}

const sortedUnique = (v: string[]) => [...new Set(v)].sort();

const CreateReq = z.object({
  name: z.string(),
  kind: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  roles: z.array(z.string()).default(() => []),
  about: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  skills: z.array(z.string()).default(() => []),
});

/**
 * Create an agent (`kind: agent`, default) or a service owned by the caller.
 * Initial functional roles need a project admin. Accepts `Idempotency-Key`.
 */
export async function create(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, CreateReq);
  const idem = idemKey(c.req.raw.headers, req);
  const name = parseName(req.name);
  const kind = req.kind ?? "agent";
  if (kind !== "agent" && kind !== "service") throw invalid("`kind` is agent or service.");
  const roles = sortedUnique(names(req.roles, "roles"));
  const skills = sortedUnique(names(req.skills, "skills"));
  const now = stNow(st);
  const ip = inProject(c, st);
  const agent: Principal = {
    id: ulid(),
    name,
    kind,
    account_id: null,
    role: "member",
    audit: false,
    about: req.about,
    created_at: now,
    paused_at: null,
    removed_at: null,
    roles,
  };
  // The reply is planned from what is written (stored with the key).
  const body = canonicalJson({
    id: agent.id,
    name: agent.name,
    kind: agent.kind,
    role: agent.role,
    roles: agent.roles,
    about: agent.about,
    skills,
    wake_from: [],
    capabilities: [...DEFAULT_CAPABILITIES].sort(),
    owner: { id: ip.me.id, name: ip.me.name },
    paused: false,
    created_at: rfc3339(now),
    runtime: null,
    can_manage: true,
  });
  const endpoint = `POST /v1/projects/${ip.project.id}/agents`;
  const op = idem === null ? null : opRecord(idem, ip.me.id, endpoint, 201, "", now);
  const res = createAgentOnce(ip.db, agent, skills, ip.me.id, now, op, () => body);
  if ("replayed" in res) return reply(res.replayed.status, res.replayed.response);
  return reply(201, body);
}

/** `GET /v1/projects/{p}/agents/{a}`. */
export function get(c: Context, st: AppState): Response {
  const now = stNow(st);
  const ip = inProject(c, st);
  return c.json(agentView(ip, findAgent(ip, c.req.param("a") ?? "").id, now));
}

const PatchReq = z.object({
  /** Null clears it; absent keeps it. */
  about: z.string().nullable().optional(),
  skills: z.array(z.string()).optional(),
  wake_from: z.array(z.string()).optional(),
  roles: z.array(z.string()).optional(),
  /** Replaces the capabilities (admins): post, dm, broadcast, urgent, invite. */
  capabilities: z.array(z.string()).optional(),
});

/** A wake rule: `owner`, `project`, `@name` or `#group`. */
function checkRule(r: string): void {
  let ok = r === "owner" || r === "project";
  if (!ok && (r.startsWith("@") || r.startsWith("#"))) {
    try {
      parseName(r.slice(1));
      ok = true;
    } catch {}
  }
  if (!ok) throw invalid(`\`wake_from\`: ${JSON.stringify(r)} is owner, project, @name or #group.`);
}

/** Change the profile (owner), the wake policy (owner) or roles and capabilities (admins). */
export async function patch(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, PatchReq);
  const skills = req.skills === undefined ? undefined : names(req.skills, "skills");
  const roles = req.roles === undefined ? null : names(req.roles, "roles");
  for (const r of req.wake_from ?? []) checkRule(r);
  const unknown = (req.capabilities ?? []).find((x) => !CAPABILITIES.includes(x));
  if (unknown !== undefined) {
    throw invalid(
      `\`capabilities\`: ${JSON.stringify(unknown)} is not one of ${CAPABILITIES.join(", ")}.`,
    );
  }
  const now = stNow(st);
  const ip = inProject(c, st);
  const agent = findAgent(ip, c.req.param("a") ?? "");
  // Only the fields sent: an absent one stays as it is.
  const u: AgentUpdate = {};
  if (req.about !== undefined) u.about = req.about;
  if (skills !== undefined) u.skills = skills;
  if (req.wake_from !== undefined) u.wake_from = req.wake_from;
  // Rights and every write in one transaction: all or nothing.
  editAgent(ip.db, ip.me.id, agent.id, u, roles, req.capabilities ?? null, now);
  return c.json(agentView(ip, agent.id, now));
}

function setPaused(c: Context, st: AppState, paused: boolean): Response {
  const now = stNow(st);
  const ip = inProject(c, st);
  const agent = findAgent(ip, c.req.param("a") ?? "");
  require(isOwner(ip, agent) || isAdmin(ip.me));
  setAgentPaused(ip.db, agent.id, paused, ip.me.id, now);
  credentialsChanged(st.hub);
  return new Response(null, { status: 204 });
}

/** `POST …/agents/{a}/pause`: every session and stream ends at once. */
export const pause = (c: Context, st: AppState) => setPaused(c, st, true);

/** `POST …/agents/{a}/resume`. */
export const resume = (c: Context, st: AppState) => setPaused(c, st, false);

const TokenReq = z.object({ scope: z.array(z.string()), rotate: z.boolean().default(false) });

/** Issue a service token (owner, services only); with `rotate`, earlier tokens stop working. Shown once. */
export async function serviceToken(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, TokenReq);
  const now = stNow(st);
  const ip = inProject(c, st);
  const agent = findAgent(ip, c.req.param("a") ?? "");
  require(isOwner(ip, agent));
  if (agent.kind !== "service") {
    throw invalid("Service tokens are for services; agents sign in with a device key.");
  }
  const token = makeToken("service", ip.project.id, newSecret());
  // Canonical grants: group ids, so a rename never retargets them.
  const items = canonical(ip.db, ip.project.id, req.scope);
  issueServiceToken(ip.db, agent.id, hash(token), JSON.stringify(items), req.rotate, ip.me.id, now);
  if (req.rotate) credentialsChanged(st.hub);
  return c.json({ token, scope: display(ip.db, ip.project.id, items) }, 201);
}

/** Issue a one-time enrollment code (owner only); shown once. */
export function enrollmentCode(c: Context, st: AppState): Response {
  const now = stNow(st);
  const ip = inProject(c, st);
  const agent = findAgent(ip, c.req.param("a") ?? "");
  require(isOwner(ip, agent) && agent.kind === "agent");
  const code = newUserCode();
  const expires = now + CODE_TTL_MS;
  issueEnrollmentCode(ip.db, agent.id, hash(code), ip.me.id, expires, now);
  return c.json({ code: displayUserCode(code), expires_at: rfc3339(expires) }, 201);
}

/** `GET …/agents/{a}/devices` (owner or admin). */
export function devices(c: Context, st: AppState): Response {
  const ip = inProject(c, st);
  const agent = findAgent(ip, c.req.param("a") ?? "");
  require(isOwner(ip, agent) || isAdmin(ip.me));
  return c.json({ items: agentDevices(ip.db, agent.id).map(deviceView) });
}

/** `DELETE …/agents/{a}/devices/{d}` (owner or admin): its sessions end now. */
export function revokeDevice(c: Context, st: AppState): Response {
  const now = stNow(st);
  const ip = inProject(c, st);
  const agent = findAgent(ip, c.req.param("a") ?? "");
  require(isOwner(ip, agent) || isAdmin(ip.me));
  const d = c.req.param("d") ?? "";
  try {
    revokeAgentDevice(ip.db, agent.id, d.toUpperCase(), ip.me.id, now);
  } catch (e) {
    if (isKind(e, "not_found")) throw ApiError.addressNotFound(`device ${d}`);
    throw e;
  }
  // A review no reviewer can take any more goes to a person.
  maintain(ip.project.id, "review roster", () =>
    reviewRoster(ip.project, ip.db, st.msgLimits, now, ip),
  );
  credentialsChanged(st.hub);
  notify(st.hub, ip.project.id);
  return new Response(null, { status: 204 });
}
