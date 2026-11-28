/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agent enrollment, no account involved (hitmeup-server routes/agent_auth.rs):
// `POST /v1/enroll/challenge` and `POST /v1/enroll`: a one-time code plus a
// proof of possession of the new device key. Sign-in is in agent-sessions.ts.
// Signed strings and token forms are in `@hitmeup/proto` agent-auth.

import { ApiError, enrollMessage, fingerprint, looksLikeId, ulid } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store";
import {
  enrollChallenge as challengeFor,
  enroll as enrollDevice,
} from "@hitmeup/store/src/project/enroll.ts";
import {
  type Principal,
  principal,
  principalByName,
} from "@hitmeup/store/src/project/principals.ts";
import { serverId } from "@hitmeup/store/src/server/index.ts";
import { type Project, project } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { verifyStrict } from "../ed25519.ts";
import { invalid } from "../errors.ts";
import { hit } from "../limiter.ts";
import { getProjectDb } from "../projects.ts";
import { hash, newSecret, normalizeUserCode, rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { deviceView } from "./agent-views.ts";

/** An enrollment nonce lives this long. */
const NONCE_TTL_MS = 60_000;

const URL_SAFE = /^[A-Za-z0-9_-]*$/;
const STANDARD = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Base64, URL-safe (padding ignored) or standard; null when it is neither. */
export function b64(s: string): Uint8Array | null {
  const bare = s.replace(/=+$/, "");
  if (URL_SAFE.test(bare) && bare.length % 4 !== 1)
    return new Uint8Array(Buffer.from(bare, "base64url"));
  if (STANDARD.test(s)) return new Uint8Array(Buffer.from(s, "base64"));
  return null;
}

export const badProof = () =>
  new ApiError("auth.challenge_invalid", "The signature doesn't verify.").withHint(
    "Sign the exact string for this request with the device key, then send it at once.",
  );

/** Verify an ed25519 signature (base64) over `msg` with a raw key, strictly. */
export function verify(publicKey: Uint8Array, msg: string, signature: string): void {
  const sig = b64(signature);
  if (sig === null || !verifyStrict(publicKey, msg, sig)) throw badProof();
}

/** The project and an agent in it, by id or name; anything else is the same `address.not_found`. */
export function agentIn(st: AppState, key: string, agent: string): [Project, ProjectDb, Principal] {
  const missing = () => ApiError.addressNotFound(`${key}/${agent}`);
  const p = project(st.db, key);
  if (p === null) throw missing();
  const db = getProjectDb(st.projects, p.id);
  const found = looksLikeId(agent)
    ? principal(db, agent.toUpperCase())
    : principalByName(db, agent.replace(/^@+/, ""));
  if (found === null || found.kind !== "agent" || found.removed_at !== null) throw missing();
  return [p, db, found];
}

const EnrollChallengeReq = z.object({ project: z.string(), agent: z.string(), code: z.string() });

/** Count an attempt on the code and hand out a nonce, with the canonical ids the proof must cover. */
export async function enrollChallenge(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, EnrollChallengeReq);
  const now = stNow(st);
  // A global admission guard before any lookup; then the per-agent budget under its canonical id.
  hit(st.limits.agentAuthGate, "all", now);
  const [p, db, a] = agentIn(st, req.project, req.agent);
  hit(st.limits.agentAuth, `enroll:${a.id}`, now);
  const nonce = newSecret();
  const expires = now + NONCE_TTL_MS;
  challengeFor(db, a.id, hash(normalizeUserCode(req.code)), hash(nonce), expires, now);
  return c.json({
    nonce,
    expires_at: rfc3339(expires),
    server_id: serverId(st.db),
    project_id: p.id,
    agent_id: a.id,
  });
}

const EnrollReq = z.object({
  project: z.string(),
  agent: z.string(),
  code: z.string(),
  nonce: z.string(),
  public_key: z.string(),
  device_name: z.string(),
  store: z.string(),
  proof: z.string(),
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Bind a new device key to the agent: the proof must verify; code and nonce are consumed atomically. */
export async function enroll(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, EnrollReq);
  if (req.store !== "keychain" && req.store !== "file")
    throw invalid("`store` is keychain or file.");
  const name = req.device_name.trim();
  if (name === "" || [...name].length > 64 || CONTROL.test(name)) {
    throw invalid("`device_name` is 1-64 printable characters.");
  }
  const key = b64(req.public_key);
  if (key === null || key.length !== 32)
    throw invalid("`public_key` is a base64 ed25519 key (32 bytes).");
  const now = stNow(st);
  const [p, db, a] = agentIn(st, req.project, req.agent);
  const sid = serverId(st.db);
  verify(key, enrollMessage(sid, p.id, a.id, req.nonce, req.public_key), req.proof);
  const d = enrollDevice(
    db,
    hash(normalizeUserCode(req.code)),
    hash(req.nonce),
    {
      id: ulid(),
      agent_id: a.id,
      epoch: 0,
      name,
      fingerprint: fingerprint(key),
      public_key: key,
      store: req.store,
      created_at: now,
      last_seen_at: null,
      revoked_at: null,
    },
    now,
  );
  return c.json({ device: deviceView(d), server_id: sid, agent_id: a.id, project_id: p.id }, 201);
}
