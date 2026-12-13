/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Account-owned machines (hitmeup-server worker_machine.rs): enrollment by
// the account, proof of possession for a 15-minute session, and the
// machine's capability report.
// - `POST /v1/me/workers` `{name, public_key}`, `GET /v1/me/workers`,
//   `DELETE /v1/me/workers/{id}`;
// - `POST /v1/workers/{id}/challenge`, `POST /v1/workers/{id}/session`
//   `{challenge, signature}`;
// - `PUT /v1/worker/report` (a report).

import {
  ApiError,
  REVIEW_ROUTING_BYTES,
  reportToWire,
  signingString,
  WorkerReport,
} from "@hitmeup/proto";
import { workerReportChanged, workerServes } from "@hitmeup/store/src/project/worker-team.ts";
import { serverId } from "@hitmeup/store/src/server/index.ts";
import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import { workerReportState } from "@hitmeup/store/src/server/worker-stamps.ts";
import {
  enrollWorker,
  openWorkerSession,
  reportWorker,
  revokeWorker,
  type Worker,
  worker,
  workerChallenge,
  workerNonce,
  workersOf,
} from "@hitmeup/store/src/server/workers.ts";
import type { Context } from "hono";
import { z } from "zod";
import { accountCaller, isLive } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { smallOrder, verifyStrict } from "../ed25519.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { hit } from "../limiter.ts";
import { getProjectDb } from "../projects.ts";
import { hash, newSecret, rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { signal } from "./agents.ts";
import { workerCaller } from "./auth.ts";

/** Proof nonces expire after one minute. */
export const CHALLENGE_TTL_MS = 60_000;
/** Machine sessions require a fresh proof after fifteen minutes. */
export const SESSION_TTL_MS = 15 * 60_000;
/** The body limit of the machine routes, but the catalog's. */
export const BODY_MAX = 64 * 1024;

const view = (w: Worker) => ({
  id: w.id,
  name: w.name,
  report: w.report === null ? null : reportToWire(w.report),
  last_seen_at: w.last_seen_at === null ? null : rfc3339(w.last_seen_at),
  revoked_at: w.revoked_at === null ? null : rfc3339(w.revoked_at),
});

/** URL-safe base64 (padding optional) or standard base64. */
function decode(s: string): Uint8Array | null {
  const t = s.replace(/=+$/, "");
  if (/^[A-Za-z0-9_-]*$/.test(t)) return new Uint8Array(Buffer.from(t, "base64url"));
  if (/^[A-Za-z0-9+/]*={0,2}$/.test(s) && s.length % 4 === 0)
    return new Uint8Array(Buffer.from(s, "base64"));
  return null;
}

const badProof = () =>
  new ApiError("auth.challenge_invalid", "The machine proof is invalid, expired or already used.");

function liveAccount(c: Context, st: AppState) {
  const who = accountCaller(c.req.raw.headers, st);
  if (!isLive(st, who)) throw ApiError.authInvalid();
  return who;
}

/** `POST /v1/me/workers`. */
export async function enroll(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const req = await jsonBody(
    c,
    z.strictObject({ name: z.string(), public_key: z.string() }),
    BODY_MAX,
  );
  const name = req.name.trim();
  if (name === "" || new TextEncoder().encode(name).length > 80 || /\p{Cc}/u.test(name)) {
    throw invalid("Use a worker name of 1–80 bytes without control characters.");
  }
  const key = decode(req.public_key);
  if (key === null || key.length !== 32)
    throw invalid("public_key must be a base64-encoded 32-byte Ed25519 key.");
  if (smallOrder(key)) throw invalid("Weak Ed25519 public key.");
  const now = stNow(st);
  if (!isLive(st, who)) throw ApiError.authInvalid();
  return c.json({
    ...view(enrollWorker(st.db, who.account_id, name, key, now)),
    server_id: serverId(st.db),
  });
}

/** `GET /v1/me/workers`. */
export function list(c: Context, st: AppState): Response {
  const who = liveAccount(c, st);
  return c.json({ items: workersOf(st.db, who.account_id).map(view) });
}

/** `DELETE /v1/me/workers/{id}`. */
export function revoke(c: Context, st: AppState): Response {
  const who = liveAccount(c, st);
  const id = c.req.param("id") ?? "";
  if (!revokeWorker(st.db, who.account_id, id, stNow(st))) throw ApiError.addressNotFound("worker");
  notify(st.hub, `worker/${id}`);
  // Its catalog is gone from the owner's open pages.
  notify(st.hub, signal(who.account_id));
  return c.body(null, 204);
}

/** `POST /v1/workers/{id}/challenge`. */
export function challenge(c: Context, st: AppState): Response {
  const now = stNow(st);
  const id = c.req.param("id") ?? "";
  hit(st.limits.agentAuthGate, "worker", now);
  hit(st.limits.agentAuth, `worker:${id}`, now);
  const ch = newSecret();
  const nonce = newSecret();
  workerChallenge(st.db, id, hash(ch), nonce, now + CHALLENGE_TTL_MS, now);
  return c.json({ challenge: ch, nonce, server_id: serverId(st.db) });
}

/** `POST /v1/workers/{id}/session`. */
export async function session(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(
    c,
    z.strictObject({ challenge: z.string(), signature: z.string() }),
    BODY_MAX,
  );
  const now = stNow(st);
  hit(st.limits.agentAuthGate, "worker", now);
  const id = c.req.param("id") ?? "";
  const h = hash(req.challenge);
  const nonce = workerNonce(st.db, id, h, now);
  if (nonce === null) throw badProof();
  const w = worker(st.db, id);
  if (w === null || w.public_key.length !== 32) throw badProof();
  const sig = decode(req.signature);
  if (sig === null || sig.length !== 64) throw badProof();
  const server = serverId(st.db);
  if (!verifyStrict(w.public_key, signingString(server, id, req.challenge, nonce), sig))
    throw badProof();
  const token = `hmu_w_${newSecret()}`;
  const expires = now + SESSION_TTL_MS;
  openWorkerSession(st.db, id, h, hash(token), expires, now);
  return c.json({ token, expires_at: rfc3339(expires), server_id: server, worker_id: id });
}

/** `PUT /v1/worker/report`. */
export async function report(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const raw = await jsonBody(c, z.unknown(), 2 * 1024 * 1024 + REVIEW_ROUTING_BYTES);
  const parsed = WorkerReport.safeParse(raw);
  if (!parsed.success) {
    throw invalid(
      "Invalid worker metadata: use bounded labels and template digests, never commands or credentials.",
    );
  }
  const req = parsed.data;
  const now = stNow(st);
  const before = worker(st.db, who.worker_id)?.report ?? null;
  const kept = reportWorker(st.db, who.worker_id, who.account_id, who.token_hash, req, now);
  if (kept === false) throw ApiError.authInvalid();
  // A drain report older than the stored one: answered normally, changes nothing.
  if (kept === "stale") return c.body(null, 204);
  // What the machine does changed: each project it serves is told, so an open Team page reads it again.
  if (workerReportState(before) !== workerReportState(req)) {
    for (const p of listProjects(st.db)) {
      let pdb: ReturnType<typeof getProjectDb>;
      try {
        pdb = getProjectDb(st.projects, p.id);
      } catch {
        continue;
      }
      if (workerServes(pdb, who.worker_id)) {
        workerReportChanged(pdb, who.worker_id);
        notify(st.hub, p.id);
      }
    }
    // Its owner's open pages too, also when it serves no project.
    notify(st.hub, signal(who.account_id));
  }
  return c.body(null, 204);
}
