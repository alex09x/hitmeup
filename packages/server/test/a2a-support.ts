/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A gateway test helpers (hitmeup-server tests/a2a_gateway.rs helpers):
// a peer issued and exposed, raw JSON-RPC calls (what the official client
// sends), and A2A messages.

import { ulid } from "@hitmeup/proto";
import { call, type Json, ok, type Team } from "./team.ts";

/** A peer `name` issued by alex, exposed (by bob) to `agent` (default `builder`): its token. */
export async function peer(t: Team, name: string, agent = "builder"): Promise<string> {
  const v = await ok(call(t.srv, "POST", "/v1/projects/shop/a2a-peers", t.alex, { name }));
  await ok(call(t.srv, "PUT", `/v1/projects/shop/agents/${agent}/a2a/${name}`, t.bob));
  return String(v.token);
}

/** A raw JSON-RPC call to `path` as `token` (with `A2A-Version` when given): [HTTP status, response]. */
export async function rpc(
  t: Team,
  path: string,
  token: string,
  version: string | null,
  method: string,
  params: unknown,
): Promise<[number, Json]> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== "") headers.authorization = `Bearer ${token}`;
  if (version !== null) headers["A2A-Version"] = version;
  const r = await t.srv.send(path, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  return [r.status, (await r.json()) as Json];
}

/** A user message: text parts, with `extra` fields (contextId, taskId, metadata). */
export const userMessage = (texts: string[], extra: Json = {}): Json => ({
  messageId: ulid(),
  role: "ROLE_USER",
  parts: texts.map((text) => ({ text })),
  ...extra,
});

/** SendMessage params that answer at once (the default waits for the task to finish). */
export const now = (message: Json, configuration: Json = {}) => ({
  message,
  configuration: { returnImmediately: true, ...configuration },
});

/** A text request with messageId `key` that answers at once. */
export const text = (key: string, body: string) => ({
  message: { messageId: key, role: "ROLE_USER", parts: [{ text: body }] },
  configuration: { returnImmediately: true },
});

/** The task of a SendMessage answer, or throw its error. */
export function taskOf(v: Json): Json {
  const r = v.result as Json | undefined;
  if (r === undefined) throw new Error(`not a task: ${JSON.stringify(v)}`);
  return r.task as Json;
}

/** The error code of an answer. */
export const codeOf = (v: Json) => (v.error as Json | undefined)?.code;
