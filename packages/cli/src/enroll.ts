/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu agent enroll project/agent`: a new device key for this machine
// (crates/hmu/src/enroll.rs).
//
// - The new key is saved as pending before the one-time code is spent, so a
//   lost reply or a failed save never loses it; the next enroll finishes it.
// - --replace puts aside a key the server no longer accepts (revoked); a key
//   that still works is never replaced.
// - The server: $HMU_SERVER (with $HMU_TOKEN, $HMU_CA_FILE) wins over the
//   saved login; the saved login's token and CA go only to its own server.

import { realpathSync } from "node:fs";
import { admin, type Client, ClientError } from "@hitmeup/client";
import { enrollMessage, parseOrigin } from "@hitmeup/proto";
import { agentApi, signed } from "./agent.ts";
import * as keys from "./agentkey.ts";
import * as creds from "./creds.ts";
import type { Env } from "./env.ts";
import { type Failure, fail } from "./failure.ts";
import { client, config, printJson } from "./io.ts";
import { at, type Json, str } from "./json.ts";

export interface EnrollArgs {
  address: string;
  name?: string;
  store: string;
  /** Replace a key the server no longer accepts. */
  replace?: boolean;
  /** The device of a pending enrollment, when it cannot be found by key. */
  device?: string;
}

/** Where to enroll: the server, its extra CA, and a token able to issue a code. */
export interface Target {
  server: string;
  ca: string | undefined;
  token: string | undefined;
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return parseOrigin(a) === parseOrigin(b);
  } catch {
    return false;
  }
}

/** An absolute CA path, so --as works from any directory later. */
export function absoluteCa(p: string): string {
  try {
    return realpathSync(p);
  } catch (e) {
    throw fail("client.config", `CA file ${p}: ${(e as Error).message}`);
  }
}

/** The explicit environment wins; the saved login counts only for its own server. */
export function pick(
  saved: creds.Credentials | undefined,
  server: string | undefined,
  token: string | undefined,
  ca: string | undefined,
): Target {
  if (server !== undefined) {
    const own = saved && sameOrigin(saved.server, server) ? saved : undefined;
    return { server, ca: ca ?? own?.ca_file, token: token ?? own?.token };
  }
  if (saved) return { server: saved.server, ca: saved.ca_file, token: saved.token };
  throw fail("client.no_server", "which server? Log in, or set HMU_SERVER.");
}

export function target(env: Env): Target {
  const saved = config(() => creds.load(env.configDir));
  const ca = env.var("HMU_CA_FILE");
  return pick(
    saved,
    env.var("HMU_SERVER"),
    env.var("HMU_TOKEN"),
    ca === undefined ? undefined : absoluteCa(ca),
  );
}

export function done(env: Env, json: boolean, k: keys.AgentKey, device: Json): void {
  if (json) {
    printJson(env, { enrolled: `${k.project}/${k.agent}`, device });
    return;
  }
  env.out(
    `Enrolled this machine as ${k.project}/${k.agent}: device ${str(device, "id")} (${str(device, "name")}), key ${str(device, "fingerprint")}.\n`,
  );
}

export const inProgress = (p: string, a: string) =>
  fail(
    "client.enroll_in_progress",
    `another enrollment of ${p}/${a} is in progress on this machine`,
  );

/**
 * Enroll key `k` (saved as pending) with `code` and its challenge. A definite
 * refusal (4xx) drops the pending key: nothing was made. No answer, or a 5xx,
 * may have committed: the key is kept to finish later. With `ambiguous`, an
 * earlier attempt may have committed, so even a refusal keeps the key.
 */
export async function submit(
  env: Env,
  anon: Client,
  k: keys.AgentKey,
  code: string,
  ch: Json,
  a: EnrollArgs,
  ambiguous: boolean,
): Promise<Json> {
  const key = config(() => keys.signingKey(k));
  const pk = keys.publicKey(key);
  const nonce = str(ch, "nonce");
  const proof = keys.sign(key, enrollMessage(k.server_id, k.project_id, k.agent_id, nonce, pk));
  const body = {
    project: k.project,
    agent: k.agent,
    code,
    nonce,
    public_key: pk,
    device_name: a.name ?? env.hostname,
    store: a.store,
    proof,
  };
  try {
    return await admin.enroll(anon, body);
  } catch (e) {
    const status = e instanceof ClientError ? e.server?.status : undefined;
    if (!ambiguous && status !== undefined && status >= 400 && status < 500) {
      keys.dropPending(env.configDir, k.project, k.agent);
      throw agentApi(e);
    }
    const f = agentApi(e);
    f.message = `${f.message}; the new key is kept: run \`hmu agent enroll ${k.project}/${k.agent}\` again to finish`;
    throw f;
  }
}

/** The one-time code: $HMU_ENROLL_CODE, the owner's own login, or the terminal; never argv. */
export async function code(
  env: Env,
  anon: Client,
  token: string | undefined,
  p: string,
  a: string,
) {
  const given = env.var("HMU_ENROLL_CODE");
  if (given !== undefined) return given;
  if (token !== undefined) {
    try {
      const v = await admin.enrollmentCode(anon.withToken(token), p, a);
      const c = at(v, "code");
      if (typeof c === "string") return c;
    } catch {
      // Not the owner, or not reached: ask.
    }
  }
  const typed = env.prompt(`Enrollment code for ${p}/${a}: `);
  if (typed === undefined) {
    throw fail("client.no_code", "an enrollment code is needed: set HMU_ENROLL_CODE or type it");
  }
  return typed;
}

/** Save the finished key, then forget the pending one; never over a live key. */
export function finish(dir: string, k: keys.AgentKey): void {
  if (config(() => keys.load(dir, k.project, k.agent))) {
    throw fail(
      "client.already_enrolled",
      `${k.project}/${k.agent} got enrolled meanwhile; the new key stays pending`,
    );
  }
  try {
    keys.save(dir, k);
  } catch (e) {
    throw fail(
      "client.config",
      `${(e as Error).message}; the new key is kept as pending: run \`hmu agent enroll\` again to finish`,
    );
  }
  config(() => keys.dropPending(dir, k.project, k.agent));
}

/** --replace: put aside a key only if the server no longer accepts it. */
async function replace(env: Env, old: keys.AgentKey): Promise<void> {
  const c = client(old.server, old.ca_file);
  try {
    await signed(c, old, undefined, { op: "open" });
  } catch (e) {
    // Only a dead device is replaced; a paused agent or an unreachable server keeps the key.
    if ((e as Failure).errorCode !== "auth.device_revoked") throw e;
    config(() => keys.archive(env.configDir, old));
    return;
  }
  throw fail(
    "client.already_enrolled",
    `device ${old.device_id} of ${old.project}/${old.agent} still works; revoke it first (hmu agent revoke ${old.agent} ${old.device_id})`,
  );
}

/** `hmu agent enroll`. */
export async function enroll(env: Env, json: boolean, a: EnrollArgs): Promise<void> {
  if (a.store !== "file") {
    throw fail(
      "auth.keystore_locked",
      "the OS keychain store isn't available yet; use --store file",
    );
  }
  const pa = keys.parseAddress(a.address);
  if (!pa) throw fail("client.usage", "the agent is project/agent, e.g. shop/builder");
  const [p, name] = pa;
  const dir = env.configDir;
  // One enrollment of this agent at a time on this machine, from the first
  // check to the last write (resume included).
  using _ = config(() => keys.enrollLock(dir, p, name)) ?? throwIt(inProgress(p, name));
  const old = config(() => keys.load(dir, p, name));
  if (old) {
    if (!a.replace) {
      throw fail(
        "client.already_enrolled",
        `${p}/${name} is already enrolled on this machine (device ${old.device_id}). If that device was revoked, enroll again with --replace.`,
      );
    }
    await replace(env, old);
  }
  const pending = config(() => keys.loadPending(dir, p, name));
  if (pending) {
    const { resume } = await import("./enroll-resume.ts");
    await resume(env, json, pending, a);
    return;
  }
  const t = target(env);
  const anon = client(t.server, t.ca);
  const c = await code(env, anon, t.token, p, name);
  let ch: Json;
  try {
    ch = await admin.enrollChallenge(anon, p, name, c);
  } catch (e) {
    throw agentApi(e);
  }
  const k: keys.AgentKey = {
    server: anon.server,
    server_id: str(ch, "server_id"),
    project: p,
    project_id: str(ch, "project_id"),
    agent: name,
    agent_id: str(ch, "agent_id"),
    device_id: "",
    store: a.store,
    secret: keys.secretOf(keys.generate()),
    ...(t.ca === undefined ? {} : { ca_file: t.ca }),
  };
  try {
    keys.savePending(dir, k);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw inProgress(p, name);
    throw fail("client.config", `cannot save the new key: ${(e as Error).message}`);
  }
  const v = await submit(env, anon, k, c, ch, a, false);
  const enrolled = { ...k, device_id: str(at(v, "device"), "id") };
  finish(dir, enrolled);
  done(env, json, enrolled, at(v, "device"));
}

function throwIt(f: Failure): never {
  throw f;
}
