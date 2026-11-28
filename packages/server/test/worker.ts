/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Machines in tests (hitmeup-server tests/worker_machine.rs helpers).

import { expect } from "bun:test";
import type { KeyObject } from "node:crypto";
import { signingString } from "@hitmeup/proto";
import { publicKey, sign } from "./agent.ts";
import { post, type TestServer } from "./support.ts";
import { call, type Json } from "./team.ts";

/** `method path` as `token` (none when empty), with a JSON body. */
export function request(s: TestServer, method: string, path: string, token: string, body: unknown) {
  const headers: Record<string, string> = {
    "Hmu-Version": "1",
    "content-type": "application/json",
  };
  if (token !== "") headers.authorization = `Bearer ${token}`;
  return s.send(path, { method, headers, body: JSON.stringify(body) });
}

/** Enroll a machine with key `k` as `token`: its id. */
export async function enrollMachine(
  s: TestServer,
  token: string,
  k: KeyObject,
  name = "build-mac",
): Promise<string> {
  const r = await request(s, "POST", "/v1/me/workers", token, { name, public_key: publicKey(k) });
  expect(r.status).toBe(200);
  return String(((await r.json()) as Json).id);
}

export async function challenge(s: TestServer, id: string): Promise<Json> {
  const r = await post(s, `/v1/workers/${id}/challenge`, {});
  expect(r.status).toBe(200);
  return (await r.json()) as Json;
}

export const proof = (c: Json, id: string, k: KeyObject) => ({
  challenge: c.challenge,
  signature: sign(k, signingString(String(c.server_id), id, String(c.challenge), String(c.nonce))),
});

/** A new machine session of `id`: its token. */
export async function machineSession(s: TestServer, id: string, k: KeyObject): Promise<string> {
  const c = await challenge(s, id);
  const r = await post(s, `/v1/workers/${id}/session`, proof(c, id, k));
  expect(r.status).toBe(200);
  const v = (await r.json()) as Json;
  expect(v.worker_id).toBe(id);
  expect(v.server_id).toBe(c.server_id);
  expect(String(v.expires_at).endsWith("Z")).toBe(true);
  return String(v.token);
}

export const report = (): Json => ({
  recipes: [{ role: "reviewer", recipe: "review", tool: "codex", model: "gpt-6", family: "gpt" }],
  templates: [{ name: "rust", checks: [["unit"]], timeout_s: 600, digest: "ab".repeat(32) }],
  slot: 1,
  active: "review",
});

export const machine = (
  s: TestServer,
  method: string,
  path: string,
  token: string,
  body?: unknown,
) => call(s, method, path, token, body);
