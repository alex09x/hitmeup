/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// People's commands for projects, invites, groups and their agents
// (crates/hmu/src/admin_cmds.rs).

import { admin as api, type Client } from "@hitmeup/client";
import type { Env } from "./env.ts";
import { call } from "./failure.ts";
import { printJson } from "./io.ts";
import { at, type Json, list, str } from "./json.ts";
import { project as projectOf } from "./messages.ts";
import { line, pad } from "./msgfmt.ts";

/** A person's command: the client, the project as given, and --json. */
export interface Ctx {
  client: Client;
  project: string | undefined;
  json: boolean;
}

const show = (env: Env, c: Ctx, v: Json, text: string) =>
  c.json ? printJson(env, v) : env.out(text);
const s = (v: Json, k: string) => line(str(v, k), 200);
const project = (env: Env, c: Ctx) =>
  projectOf({ client: c.client, project: c.project, as: undefined, json: c.json }, env);

/** The invite token of a URL (`…/invite/<token>`) or a bare token. */
export const inviteToken = (s: string) => s.slice(s.lastIndexOf("/") + 1);

export async function projectNew(env: Env, c: Ctx, name: string) {
  const v = await call(api.createProject(c.client, name));
  const n = s(v, "name");
  show(
    env,
    c,
    v,
    `created project ${n} (${s(v, "id")})\n` +
      `Only the members of ${n} see it. To invite someone: hmu -p ${n} invite --role member\n`,
  );
}

export async function projectList(env: Env, c: Ctx) {
  const v = await call(api.projects(c.client));
  show(
    env,
    c,
    v,
    list(v, "items")
      .map((p) => `${s(p, "id")}  ${s(p, "name")}\n`)
      .join(""),
  );
}

/** Pause or resume one project's scheduling; the server refuses non-admins and unknown projects. */
export async function projectPause(env: Env, c: Ctx, name: string, paused: boolean) {
  const v = await call(api.pauseProject(c.client, name, paused));
  const n = line(name, 200);
  const text = paused
    ? `paused project ${n}; no new work starts until it is resumed\n`
    : `resumed project ${n}\n`;
  show(env, c, v, text);
}

export async function invite(env: Env, c: Ctx, role: string) {
  const v = await call(api.invite(c.client, project(env, c), role));
  show(
    env,
    c,
    v,
    `invite (${s(v, "role")}), single use, until ${s(v, "expires_at")}:\n${s(v, "url")}\n`,
  );
}

export async function join(env: Env, c: Ctx, inviteText: string) {
  const v = await call(api.acceptInvite(c.client, inviteToken(inviteText)));
  show(env, c, v, `joined ${s(at(v, "project"), "name")} as ${s(at(v, "principal"), "role")}\n`);
}

export async function groupNew(
  env: Env,
  c: Ctx,
  name: string,
  members: string[],
  history?: string,
) {
  const body = { name, members, history: history ?? null };
  const v = await call(api.createGroup(c.client, project(env, c), body));
  show(env, c, v, `created #${s(v, "name")}\n`);
}

export async function groupAdd(env: Env, c: Ctx, group: string, member: string, role: string) {
  const v = await call(api.putGroupMember(c.client, project(env, c), group, member, role));
  show(env, c, v, `${member} is ${role} in #${group.replace(/^#+/, "")}\n`);
}

/** Seat an agent's owner in a group; says who got the seat, or that it was already enough. A refusal is the server's reason. */
export async function groupGiveSeat(env: Env, c: Ctx, group: string, agent: string) {
  const r = await call(api.giveOwnerSeat(c.client, project(env, c), group, agent));
  const g = line(r.group.name, 200);
  const a = line(r.agent, 200);
  const o = r.owner == null ? `the owner of ${a}` : `${line(r.owner, 200)} (owner of ${a})`;
  const text =
    r.outcome === "given"
      ? `gave ${o} a member seat in group ${g}; ${a} may act there now\n`
      : `${o} already has a seat in group ${g} that is enough; nothing changed\n`;
  show(env, c, r, text);
}

export interface AgentNew {
  service?: boolean;
  about?: string;
  skills?: string[];
  roles?: string[];
}

export async function agentNew(env: Env, c: Ctx, name: string, o: AgentNew) {
  const p = project(env, c);
  const body = {
    name,
    kind: o.service ? "service" : "agent",
    about: o.about ?? null,
    skills: o.skills ?? [],
    roles: o.roles ?? [],
  };
  const v = await call(api.createAgent(c.client, p, body));
  const next = o.service
    ? `hmu agent token ${name} --scope post:#…`
    : `hmu agent enroll ${p}/${name}`;
  show(env, c, v, `created ${s(v, "kind")} ${s(v, "name")} (${s(v, "id")}). Next: ${next}\n`);
}

export async function agentCode(env: Env, c: Ctx, agent: string) {
  const p = project(env, c);
  const v = await call(api.enrollmentCode(c.client, p, agent));
  show(
    env,
    c,
    v,
    `one-time code for ${p}/${agent}: ${s(v, "code")} (until ${s(v, "expires_at")}).\nOn the other machine: hmu agent enroll ${p}/${agent}  (it asks for the code)\n`,
  );
}

export async function agentDevices(env: Env, c: Ctx, agent: string) {
  const v = await call(api.agentDevices(c.client, project(env, c), agent));
  const rows = list(v, "items").map((d) => {
    const state =
      typeof at(d, "revoked_at") === "string" ? "revoked" : `last seen ${s(d, "last_seen_at")}`;
    return `${s(d, "id")}  ${pad(s(d, "name"), 16)} ${s(d, "fingerprint")}  ${state}\n`;
  });
  show(env, c, v, rows.join(""));
}

export async function agentRevoke(env: Env, c: Ctx, agent: string, device: string) {
  await call(api.revokeAgentDevice(c.client, project(env, c), agent, device));
  show(env, c, { revoked: device }, `revoked ${device} of ${agent}; its sessions ended\n`);
}

export async function agentPause(env: Env, c: Ctx, agent: string, paused: boolean) {
  await call(api.pauseAgent(c.client, project(env, c), agent, paused));
  const text = paused ? `paused ${agent}; every session ended\n` : `resumed ${agent}\n`;
  show(env, c, paused ? { paused: agent } : { resumed: agent }, text);
}

export async function agentToken(
  env: Env,
  c: Ctx,
  agent: string,
  scope: string[],
  rotate: boolean,
) {
  const v = await call(api.serviceToken(c.client, project(env, c), agent, scope, rotate));
  show(
    env,
    c,
    v,
    `service token for ${agent} (shown once; keep it in your CI's secret store):\n${s(v, "token")}\n`,
  );
}
