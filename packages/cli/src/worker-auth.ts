/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's identity on the server (crates/hmu/src/worker_auth.rs):
// enrolled once with the person's login (the key is saved before the ask,
// so a lost answer never loses it), then short sessions signed with the
// machine's key, never kept as a person's or a project's credential.

import { type Client, segment } from "@hitmeup/client";
import { publicKey, sign } from "./agentkey.ts";
import type { Env } from "./env.ts";
import { api, fail } from "./failure.ts";
import { client, session } from "./io.ts";
import { loadMachine, type Machine, machineKey, newMachine, saveMachine } from "./worker-state.ts";

export const local = (why: string) => fail("client.worker", why);

function field(v: unknown, name: string): string {
  const x = (v as Record<string, unknown> | null)?.[name];
  if (typeof x !== "string" || x === "" || /[\n\r]/.test(x))
    throw fail("client.worker_protocol", `Worker reply has no valid ${name}.`);
  return x;
}

/** The text a worker signs to open a session. */
export function signedText(m: Machine, challenge: string, nonce: string): string {
  const parts = ["hmu-worker-v1", m.server_id, m.worker_id, challenge, nonce];
  if (parts.some((s) => s === "" || /[\n\r]/.test(s)))
    throw fail("client.worker_protocol", "Worker signature fields must be nonempty single lines.");
  return parts.join("\n");
}

/** Enroll this machine as a worker named `name`; retried, it keeps the same key. */
export async function enroll(env: Env, name: string): Promise<Machine> {
  if (name.trim() === "" || name.length > 80 || /\p{Cc}/u.test(name))
    throw fail("client.usage", "Worker name needs 1..80 visible characters.");
  const { client: human, saved } = session(env);
  let m: Machine | undefined;
  try {
    m = loadMachine(env.configDir);
  } catch (e) {
    throw local((e as Error).message);
  }
  m ??= newMachine(human.server, name, saved?.ca_file ?? env.var("HMU_CA_FILE") ?? null);
  if (m.server !== human.server || m.name !== name)
    throw local("This machine is already pinned to another origin or enrollment name.");
  if (m.worker_id !== "") return m;
  // Saved before the ask: a lost answer cannot lose or replace the only key.
  saveMachine(env.configDir, m);
  let v: Record<string, unknown>;
  try {
    v = (await human.call("POST", "/v1/me/workers", {
      body: { name, public_key: publicKey(machineKey(m)) },
    })) as Record<string, unknown>;
  } catch (e) {
    throw api(e);
  }
  m.server_id = field(v, "server_id");
  const id = [(v.worker as Record<string, unknown> | undefined)?.id, v.id, v.worker_id].find(
    (x) => typeof x === "string" && x !== "" && !/[\n\r]/.test(x),
  );
  if (typeof id !== "string") throw local("Worker enrollment did not return an id.");
  m.worker_id = id;
  saveMachine(env.configDir, m);
  return m;
}

/** The enrolled machine, or how to enroll it. */
export function machine(env: Env): Machine {
  let m: Machine | undefined;
  try {
    m = loadMachine(env.configDir);
  } catch (e) {
    throw local((e as Error).message);
  }
  if (m === undefined || m.worker_id === "")
    throw local("Enroll this machine first: hmu worker enroll --name NAME.");
  return m;
}

/** A worker session: the client acting as the machine, and its token. */
export async function login(m: Machine): Promise<[Client, string]> {
  const c = client(m.server, m.ca_file ?? undefined);
  const path = `/v1/workers/${segment(m.worker_id)}`;
  try {
    const ch = await c.call("POST", `${path}/challenge`, { body: {} });
    if (field(ch, "server_id") !== m.server_id)
      throw local("Worker challenge came from a different server identity.");
    const challenge = field(ch, "challenge");
    const text = signedText(m, challenge, field(ch, "nonce"));
    const v = await c.call("POST", `${path}/session`, {
      body: { challenge, signature: sign(machineKey(m), text) },
    });
    const token = field(v, "token");
    return [c.withToken(token), token];
  } catch (e) {
    throw api(e);
  }
}
