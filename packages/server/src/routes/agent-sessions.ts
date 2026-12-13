/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agent sign-in (hitmeup-server routes/agent_auth/sessions.rs):
// `POST /v1/agent-auth/challenge`, `/session` and `/renew`: a device signs a
// one-use challenge for a 15-minute session token; every renewal needs a new
// signature.

import {
  ApiError,
  bindingDigest,
  canonicalJson,
  makeToken,
  parseToken,
  type SessionOp,
  sessionMessage,
  ulid,
} from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store";
import {
  type AgentSession,
  agentChallenge,
  challengeDevice,
  endSessionByToken,
  openSession,
  renewSession,
  sessionByToken,
} from "@hitmeup/store/src/project/agent-sessions.ts";
import { type AgentDevice, agentDevice } from "@hitmeup/store/src/project/enroll.ts";
import { serverId } from "@hitmeup/store/src/server/index.ts";
import { type Project, project } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { z } from "zod";
import { deviceLive } from "../actor.ts";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { credentialsChanged } from "../hub.ts";
import { hit } from "../limiter.ts";
import { canonical } from "../messaging/scope.ts";
import { getProjectDb } from "../projects.ts";
import { hash, newSecret, rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { agentIn, verify } from "./agent-auth.ts";
import { sessionView } from "./agent-views.ts";

/** A sign-in challenge lives this long. */
const CHALLENGE_TTL_MS = 60_000;
/** A session token lives this long. */
export const SESSION_TTL_MS = 15 * 60_000;
/** Max size of a binding's canonical JSON. */
const BINDING_MAX = 2048;

const ChallengeReq = z.object({ project: z.string(), agent_id: z.string(), device_id: z.string() });

/** A one-use challenge (60 s) for a live device of the agent. */
export async function challenge(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, ChallengeReq);
  const now = stNow(st);
  hit(st.limits.agentAuthGate, "all", now);
  const [p, db, a] = agentIn(st, req.project, req.agent_id);
  const device = req.device_id.toUpperCase();
  hit(st.limits.agentAuth, `auth:${a.id}/${device}`, now);
  const token = makeToken("challenge", p.id, newSecret());
  const expires = now + CHALLENGE_TTL_MS;
  agentChallenge(db, a.id, device, hash(token), expires);
  return c.json({
    challenge: token,
    expires_at: rfc3339(expires),
    server_id: serverId(st.db),
    project_id: p.id,
    agent_id: a.id,
  });
}

const SessionReq = z.object({
  challenge: z.string(),
  signature: z.string(),
  binding: z.unknown().transform((v) => v ?? null),
  label: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  /** Narrow the new session to these grants; a renewal keeps the session's scope. */
  scope: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? null),
});
type SessionReq = z.infer<typeof SessionReq>;

/** What a signed session request resolves to, after the signature checks. */
interface Signed {
  project: Project;
  db: ProjectDb;
  device: AgentDevice;
  challengeHash: Uint8Array;
  binding: string | null;
}

const invalidChallenge = () =>
  new ApiError(
    "auth.challenge_invalid",
    "The sign-in challenge is unknown, used or expired.",
  ).withHint("Request a new challenge and sign it at once.");

/** Check a signed challenge: its project, its device, the binding and the signature. Nothing is consumed here. */
function checkSigned(st: AppState, req: SessionReq, now: number, renewOf: string | null): Signed {
  let binding: string | null = null;
  const b = req.binding;
  if (b !== null) {
    if (typeof b !== "object" || Array.isArray(b)) throw invalid("`binding` is a JSON object.");
    binding = canonicalJson(b);
    if (Buffer.byteLength(binding) > BINDING_MAX) {
      throw invalid(`\`binding\` is at most ${BINDING_MAX} bytes of JSON.`);
    }
  }
  const parsed = parseToken(req.challenge);
  if (parsed === undefined || parsed.kind !== "challenge") throw invalidChallenge();
  const p = project(st.db, parsed.projectId);
  if (p === null) throw invalidChallenge();
  const db = getProjectDb(st.projects, p.id);
  const challengeHash = hash(req.challenge);
  const found = challengeDevice(db, challengeHash, now);
  if (found === null) throw invalidChallenge();
  const device = agentDevice(db, found.device_id);
  if (device === null) throw invalidChallenge();
  if (!deviceLive(st.db, db, device, now)) throw ApiError.authInvalid();
  // What the signature allows: opening with exactly the requested scope, or
  // renewing exactly the bearer's session at its current generation.
  let op: SessionOp = { op: "open", scope: req.scope ?? undefined };
  if (renewOf !== null) {
    const current = sessionByToken(db, hash(renewOf), now);
    if (current === null) throw ApiError.authInvalid();
    op = { op: "renew", sessionId: current.id, generation: current.generation };
  }
  const msg = sessionMessage({
    serverId: serverId(st.db),
    projectId: p.id,
    agentId: device.agent_id,
    deviceId: device.id,
    nonce: req.challenge,
    expiresAt: rfc3339(found.expires_at),
    bindingDigest: bindingDigest(b ?? undefined),
    op,
  });
  verify(device.public_key, msg, req.signature);
  return { project: p, db, device, challengeHash, binding };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Open a session: a 15-minute token bound to the signed binding. */
export async function session(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, SessionReq);
  const label = req.label ?? "";
  if ([...label].length > 64 || CONTROL.test(label))
    throw invalid("`label` is at most 64 printable characters.");
  const now = stNow(st);
  const s = checkSigned(st, req, now, null);
  const scope =
    req.scope === null ? null : JSON.stringify(canonical(s.db, s.project.id, req.scope));
  const token = makeToken("session", s.project.id, newSecret());
  const draft: AgentSession = {
    id: ulid(),
    agent_id: s.device.agent_id,
    device_id: s.device.id,
    label: label === "" ? s.device.name : label,
    binding: s.binding,
    scope,
    generation: 1,
    started_at: now,
    token_expires_at: now + SESSION_TTL_MS,
    last_seen_at: null,
    ended_at: null,
    alias: "",
  };
  const opened = openSession(s.db, s.challengeHash, draft, hash(token), now);
  return c.json(
    { token, session: sessionView(opened), expires_at: rfc3339(opened.token_expires_at) },
    201,
  );
}

/** Renew the session behind the bearer token with a fresh signed challenge: a new token, the old one stops. */
export async function renew(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, SessionReq);
  const raw = c.req.header("authorization");
  if (raw === undefined || !raw.startsWith("Bearer ")) throw ApiError.authRequired();
  const bearer = raw.slice("Bearer ".length).trim();
  const now = stNow(st);
  const parsed = parseToken(bearer);
  if (parsed === undefined || parsed.kind !== "session") throw ApiError.authInvalid();
  if (req.scope !== null) {
    throw invalid("A renewal keeps the session's scope; open a new session for another one.");
  }
  const s = checkSigned(st, req, now, bearer);
  if (s.project.id !== parsed.projectId) throw invalidChallenge();
  // The store swaps the token only if `bearer` is still the session's current,
  // unexpired token and the challenge is for that session's device.
  const token = makeToken("session", parsed.projectId, newSecret());
  const renewed = renewSession(
    s.db,
    hash(bearer),
    s.challengeHash,
    s.binding,
    hash(token),
    now + SESSION_TTL_MS,
    now,
  );
  // Streams opened with the old token end; the client reconnects with the new one.
  credentialsChanged(st.hub);
  return c.json({
    token,
    session: sessionView(renewed),
    expires_at: rfc3339(renewed.token_expires_at),
  });
}

/** End only the session authenticated by this request. */
export function close(c: Context, st: AppState): Response {
  const raw = c.req.header("authorization");
  if (raw === undefined || !raw.startsWith("Bearer ")) throw ApiError.authRequired();
  const bearer = raw.slice("Bearer ".length).trim();
  const parsed = parseToken(bearer);
  if (parsed === undefined || parsed.kind !== "session") throw ApiError.authInvalid();
  const p = project(st.db, parsed.projectId);
  if (p === null) throw ApiError.authInvalid();
  const db = getProjectDb(st.projects, p.id);
  if (endSessionByToken(db, hash(bearer), stNow(st))) credentialsChanged(st.hub);
  return c.body(null, 204);
}
