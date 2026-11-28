/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Finishing a pending enrollment (crates/hmu/src/enroll_resume.rs).
//
// - It works against the pending record's own server and CA, whatever server
//   the environment selects now; the owner's token is used only for that
//   same server.
// - The device is found by the key's fingerprint in the owner's device list,
//   or named with --device. Either way the key must prove it is that device:
//   a session is opened with it (the server checks the signature) and kept.
// - When the owner's list shows no device with this key at all, the first
//   attempt never reached the server: the same key is enrolled again with a
//   fresh code. Without the list, a fresh code given in $HMU_ENROLL_CODE does
//   the same.

import { admin } from "@hitmeup/client";
import { fingerprint } from "@hitmeup/proto";
import { agentApi, cache, signed } from "./agent.ts";
import * as keys from "./agentkey.ts";
import { code, done, type EnrollArgs, finish, sameOrigin, submit, target } from "./enroll.ts";
import { type Env, EXIT_AUTH } from "./env.ts";
import { type Failure, fail } from "./failure.ts";
import { client, config } from "./io.ts";
import { at, type Json, list, str } from "./json.ts";

function ownerToken(env: Env, server: string): string | undefined {
  try {
    const t = target(env);
    return sameOrigin(t.server, server) ? t.token : undefined;
  } catch {
    return undefined;
  }
}

/** Finish pending enrollment `pending`. */
export async function resume(env: Env, json: boolean, pending: keys.AgentKey, a: EnrollArgs) {
  let k = pending;
  const { project: p, agent: name } = k;
  const anon = client(k.server, k.ca_file);
  const token = ownerToken(env, k.server);
  const raw = Buffer.from(keys.publicKey(config(() => keys.signingKey(k))), "base64url");
  const fp = fingerprint(raw);
  // The owner's view of this agent's devices, when we can ask.
  let listed: Json[] | undefined;
  if (token !== undefined) {
    try {
      listed = list(await admin.agentDevices(anon.withToken(token), p, name), "items");
    } catch {
      listed = undefined;
    }
  }
  const withKey = (listed ?? []).filter((d) => at(d, "fingerprint") === fp);
  const live = withKey.find(
    (d) => at(d, "revoked_at") === null || at(d, "revoked_at") === undefined,
  );
  const neverSent = listed ? withKey.length === 0 : env.var("HMU_ENROLL_CODE") !== undefined;
  let id: string;
  if (live) id = str(live, "id");
  else if (a.device !== undefined) id = a.device.toUpperCase();
  else if (neverSent) {
    // The first attempt never reached the server: the same key, a fresh code.
    const c = await code(env, anon, token, p, name);
    let ch: Json;
    try {
      ch = await admin.enrollChallenge(anon, p, name, c);
    } catch (e) {
      throw agentApi(e);
    }
    k = {
      ...k,
      server_id: str(ch, "server_id"),
      project_id: str(ch, "project_id"),
      agent_id: str(ch, "agent_id"),
    };
    // Without the owner's list, the first attempt may have committed.
    const v = await submit(env, anon, k, c, ch, a, listed === undefined);
    const enrolled = { ...k, device_id: str(at(v, "device"), "id") };
    finish(env.configDir, enrolled);
    done(env, json, enrolled, at(v, "device"));
    return;
  } else {
    throw fail(
      "client.enroll_pending",
      `an enrollment of ${p}/${name} with key ${fp} didn't finish. Pass --device <id> (see \`hmu agent devices ${name}\` for that fingerprint); if the first attempt never reached the server, set HMU_ENROLL_CODE to a fresh code`,
    );
  }
  k = { ...k, device_id: id };
  // Prove the server knows this key as that device: open a session with it
  // (the signature is checked there), and keep that session.
  const refused = (e: unknown) => {
    const f = e instanceof Error && e.name === "Failure" ? (e as Failure) : agentApi(e);
    return Object.assign(f, {
      code: EXIT_AUTH,
      message: `the pending key isn't device ${k.device_id} of ${p}/${name}: ${f.message}`,
    });
  };
  let session: Json;
  try {
    session = await admin.openSession(anon, await signed(anon, k, undefined, { op: "open" }));
  } catch (e) {
    throw refused(e);
  }
  finish(env.configDir, k);
  config(() => keys.saveSession(env.configDir, k.agent_id, cache(session)));
  done(env, json, k, live ?? { id: k.device_id, name: "", fingerprint: fp });
}
