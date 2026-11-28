/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agents in tests (hitmeup-server tests/common/agent.rs): create one, enroll
// a device with a real ed25519 key, and sign in, the way `hmu` does.

import { createPrivateKey, createPublicKey, sign as edSign, type KeyObject } from "node:crypto";
import { bindingDigest, enrollMessage, type SessionOp, sessionMessage } from "@hitmeup/proto";
import { post, type TestServer } from "./support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

/** An enrolled device. */
export interface Device {
  key: KeyObject;
  project_id: string;
  agent_id: string;
  device_id: string;
  server_id: string;
}

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

/** A deterministic key from a seed byte. */
export const key = (seed: number) =>
  createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, Buffer.alloc(32, seed)]),
    format: "der",
    type: "pkcs8",
  });

/** Base64url of a signature over `msg`. */
export const sign = (k: KeyObject, msg: string) =>
  edSign(null, Buffer.from(msg), k).toString("base64url");

/** Base64url of the raw public key. */
export const publicKey = (k: KeyObject) =>
  (createPublicKey(k).export({ format: "der", type: "spki" }) as Buffer)
    .subarray(-32)
    .toString("base64url");

/** `POST /v1/projects/{project}/agents` as `owner`. */
export const create = (t: Team, owner: string, body: unknown) =>
  call(t.srv, "POST", `/v1/projects/${t.name}/agents`, owner, body);

/** A one-time code for `agent`, issued by `owner`. */
export async function code(t: Team, owner: string, agent: string): Promise<string> {
  const v = await ok(
    call(t.srv, "POST", `/v1/projects/${t.name}/agents/${agent}/enrollment-codes`, owner),
  );
  return String(v.code);
}

/** Run the enrollment with `k`; a failure throws its response body. */
export async function enroll(
  srv: TestServer,
  project: string,
  agent: string,
  c: string,
  k: KeyObject,
): Promise<Device> {
  const ch = (await (
    await post(srv, "/v1/enroll/challenge", { project, agent, code: c })
  ).json()) as Json;
  if ("error" in ch) throw ch;
  const pk = publicKey(k);
  const msg = enrollMessage(
    String(ch.server_id),
    String(ch.project_id),
    String(ch.agent_id),
    String(ch.nonce),
    pk,
  );
  const body = {
    project,
    agent,
    code: c,
    nonce: ch.nonce,
    public_key: pk,
    device_name: "ram7",
    store: "file",
    proof: sign(k, msg),
  };
  const v = (await (await post(srv, "/v1/enroll", body)).json()) as Json;
  if ("error" in v) throw v;
  return {
    key: k,
    project_id: String(v.project_id),
    agent_id: String(v.agent_id),
    device_id: String((v.device as Json).id),
    server_id: String(v.server_id),
  };
}

/** Set the capabilities of `agent` (alex, the project owner, grants them). */
export const grant = async (t: Team, agent: string, caps: string[]) => {
  await ok(
    call(t.srv, "PATCH", `/v1/projects/shop/agents/${agent}`, t.alex, { capabilities: caps }),
  );
};

/** Create `name` (an agent owned by `owner`) and enroll one device. */
export async function agent(t: Team, owner: string, name: string, seed: number): Promise<Device> {
  await ok(create(t, owner, { name }));
  return enroll(t.srv, t.name, name, await code(t, owner, name), key(seed));
}

/** A challenge for `d`: `[challenge, expires_at]`; a failure throws its body. */
export async function challenge(srv: TestServer, d: Device): Promise<[string, string]> {
  const body = { project: d.project_id, agent_id: d.agent_id, device_id: d.device_id };
  const v = (await (await post(srv, "/v1/agent-auth/challenge", body)).json()) as Json;
  if ("error" in v) throw v;
  return [String(v.challenge), String(v.expires_at)];
}

/** The signed body for operation `op` (the scope of an open is included in the body as it was signed). */
export function signedFor(
  d: Device,
  ch: string,
  expiresAt: string,
  binding: unknown,
  op: SessionOp,
): Json {
  const msg = sessionMessage({
    serverId: d.server_id,
    projectId: d.project_id,
    agentId: d.agent_id,
    deviceId: d.device_id,
    nonce: ch,
    expiresAt,
    bindingDigest: bindingDigest(binding ?? undefined),
    op,
  });
  const body: Json = { challenge: ch, signature: sign(d.key, msg), binding: binding ?? null };
  if (op.op === "open" && op.scope !== undefined) body.scope = op.scope;
  return body;
}

/** The signed body for `/session` (no scope). */
export const signed = (d: Device, ch: string, expiresAt: string, binding: unknown = null) =>
  signedFor(d, ch, expiresAt, binding, { op: "open" });

/** The signed body to renew `session` (a `/session` reply or a session view). */
export function signedRenew(
  d: Device,
  ch: string,
  expiresAt: string,
  binding: unknown,
  session: Json,
): Json {
  const s = (
    typeof session.session === "object" && session.session !== null ? session.session : session
  ) as Json;
  return signedFor(d, ch, expiresAt, binding, {
    op: "renew",
    sessionId: String(s.id),
    generation: Number(s.generation),
  });
}

/** Sign in: the session response (`token`, `session`, `expires_at`). */
export async function session(srv: TestServer, d: Device, binding: unknown = null): Promise<Json> {
  const [ch, exp] = await challenge(srv, d);
  return ok(post(srv, "/v1/agent-auth/session", signed(d, ch, exp, binding)));
}

/** A signed-in agent's session token. */
export const token = async (srv: TestServer, d: Device) => String((await session(srv, d)).token);

/** `POST /v1/agent-auth/renew` with the current token. */
export const renew = (srv: TestServer, bearer: string, body: unknown) =>
  srv.send("/v1/agent-auth/renew", {
    method: "POST",
    headers: {
      "Hmu-Version": "1",
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
