/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Projects, invites, groups and agents, plus the calls an agent device makes
// before it has a session (crates/hitmeup-client/src/admin.rs). Replies are
// JSON values.

import { GiveSeatReply } from "@hitmeup/proto";
import type { Client } from "./client.ts";
import { ClientError } from "./error.ts";
import { getJson, json } from "./messaging.ts";
import { segment } from "./types.ts";

export const putJson = (c: Client, path: string, body: unknown) => json(c, "PUT", path, body);
export const patchJson = (c: Client, path: string, body: unknown) => json(c, "PATCH", path, body);
export const postJson = (c: Client, path: string, body?: unknown) => json(c, "POST", path, body);
export const deleteJson = (c: Client, path: string) => json(c, "DELETE", path);

const project = (p: string) => `/v1/projects/${segment(p)}`;
const agent = (p: string, a: string, rest = "") => `${project(p)}/agents/${segment(a)}${rest}`;

/** Create a project; with `key`, a retry with the same name answers as the first did. */
export const createProject = (c: Client, name: string, key?: string) =>
  json(c, "POST", "/v1/projects", { name }, key);

/** Pause (`true`) or resume the project's scheduling; the reply is `{pause}`. */
export const pauseProject = (c: Client, p: string, paused: boolean) =>
  postJson(c, `${project(p)}${paused ? "/pause" : "/resume"}`);

/** The caller's projects. */
export const projects = (c: Client) => getJson(c, "/v1/projects");

/** A link that signs the caller's account in to the web board once and opens `next` (a path under /app). */
export const webLink = (c: Client, next?: string) =>
  postJson(c, "/v1/auth/web-link", next === undefined ? {} : { next });

/** An invite link with a role. */
export const invite = (c: Client, p: string, role: string) =>
  postJson(c, `${project(p)}/invites`, { role });

/** Accept an invite token. */
export const acceptInvite = (c: Client, token: string) =>
  postJson(c, `/v1/invites/${segment(token)}/accept`);

/** Remove a member. */
export async function removeMember(c: Client, p: string, member: string): Promise<void> {
  await deleteJson(c, `${project(p)}/members/${segment(member)}`);
}

/** Create a group. */
export const createGroup = (c: Client, p: string, body: unknown) =>
  postJson(c, `${project(p)}/groups`, body);

/** Add a member to a group, or change its role there. */
export const putGroupMember = (c: Client, p: string, group: string, member: string, role: string) =>
  putJson(c, `${project(p)}/groups/${segment(group)}/members/${segment(member)}`, { role });

/**
 * Seat `agent`'s owner in `group` as member so the agent may act there. An existing
 * seat is never changed; a reader seat or an owner outside the project is refused
 * (the error carries the reason and the command).
 */
export async function giveOwnerSeat(
  c: Client,
  p: string,
  group: string,
  agent: string,
): Promise<GiveSeatReply> {
  const r = await c.call("POST", `${project(p)}/groups/${segment(group)}/owner-seat`, {
    body: { agent },
    schema: GiveSeatReply,
  });
  if (r === undefined) throw ClientError.protocol("empty reply to the give-seat call");
  return r;
}

/** Create an agent or service owned by the caller. */
export const createAgent = (c: Client, p: string, body: unknown) =>
  postJson(c, `${project(p)}/agents`, body);

/** A one-time enrollment code (owner). */
export const enrollmentCode = (c: Client, p: string, a: string) =>
  postJson(c, agent(p, a, "/enrollment-codes"));

/** An agent's devices. */
export const agentDevices = (c: Client, p: string, a: string) =>
  getJson(c, agent(p, a, "/devices"));

/** Revoke an agent device. */
export async function revokeAgentDevice(c: Client, p: string, a: string, device: string) {
  await deleteJson(c, agent(p, a, `/devices/${segment(device)}`));
}

/** Pause (`true`) or resume an agent. */
export async function pauseAgent(c: Client, p: string, a: string, paused: boolean) {
  await postJson(c, agent(p, a, paused ? "/pause" : "/resume"));
}

/** A service token, shown once. */
export const serviceToken = (c: Client, p: string, a: string, scope: string[], rotate: boolean) =>
  postJson(c, agent(p, a, "/service-tokens"), { scope, rotate });

/** `POST /v1/enroll/challenge` (no login). */
export const enrollChallenge = (c: Client, p: string, a: string, code: string) =>
  postJson(c, "/v1/enroll/challenge", { project: p, agent: a, code });

/** `POST /v1/enroll` (no login). */
export const enroll = (c: Client, body: unknown) => postJson(c, "/v1/enroll", body);

/** `POST /v1/agent-auth/challenge` (no login). */
export const agentChallenge = (c: Client, p: string, agentId: string, deviceId: string) =>
  postJson(c, "/v1/agent-auth/challenge", { project: p, agent_id: agentId, device_id: deviceId });

/** `POST /v1/agent-auth/session` (no login). */
export const openSession = (c: Client, body: unknown) =>
  postJson(c, "/v1/agent-auth/session", body);

/** `POST /v1/agent-auth/renew` with the current session token. */
export const renewSession = (c: Client, body: unknown) => postJson(c, "/v1/agent-auth/renew", body);
