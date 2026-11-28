/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's protected machine identity and the role bindings
// (crates/hmu/src/worker_state.rs). In `<config>/worker/`, owner-only:
// `machine.json` (the machine's key, made before its enrollment is asked)
// and `bindings.json` (which agent each project's role is). A role's agent
// key is a reference to the machine's, never a copy of it.

import { closeSync, fsyncSync, lstatSync, openSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import { type AgentKey, generate, secretOf, setWorkerKey, signingKeyOf } from "./agentkey.ts";
import { type FileLock, tryLock } from "./lock.ts";

export const Machine = z.object({
  server: z.string(),
  server_id: z.string(),
  worker_id: z.string(),
  name: z.string(),
  secret: z.string(),
  ca_file: z.string().nullable().default(null),
});
export type Machine = z.infer<typeof Machine>;

export const Binding = z.object({
  project: z.string(),
  project_id: z.string(),
  agent: z.string(),
  agent_id: z.string(),
  device_id: z.string(),
});
export type Binding = z.infer<typeof Binding>;

export const stateDir = (config: string) => join(config, "worker");

/** Refuse links and broad permissions, a state directory that was there before too. */
export function protectedPath(path: string, directory: boolean): void {
  const m = lstatSync(path);
  if (m.isSymbolicLink() || (directory && !m.isDirectory()) || (!directory && !m.isFile())) {
    throw new Error("Worker state must be a regular owner-only file/directory.");
  }
  if ((m.mode & 0o077) !== 0 || (process.getuid !== undefined && m.uid !== process.getuid())) {
    throw new Error("Worker state must belong to this user and have owner-only permissions.");
  }
}

export function prepare(config: string): string {
  const d = stateDir(config);
  files.createDir(d);
  protectedPath(d, true);
  return d;
}

/** The one worker process of this config. */
export function lockWorker(config: string): FileLock {
  const d = prepare(config);
  const held = tryLock(join(d, "lock"));
  if (held === undefined) throw new Error(`another worker works with ${d} already`);
  return held;
}

/** Save `name` in the worker's folder, its directory entry synced too. */
export function persist(config: string, name: string, body: string): void {
  const d = prepare(config);
  files.save(d, name, body);
  const fd = openSync(d, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export function loadMachine(config: string): Machine | undefined {
  const d = stateDir(config);
  if (!exists(d)) return undefined;
  protectedPath(d, true);
  const path = join(d, "machine.json");
  if (!exists(path)) return undefined;
  protectedPath(path, false);
  return Machine.parse(files.loadJson(d, "machine.json"));
}

export const saveMachine = (config: string, m: Machine) =>
  persist(config, "machine.json", JSON.stringify(m));

/** A new machine identity with a fresh key, for `server` under `name`. */
export const newMachine = (server: string, name: string, caFile: string | null): Machine => ({
  server,
  server_id: "",
  worker_id: "",
  name,
  secret: secretOf(generate()),
  ca_file: caFile,
});

/** The machine's signing key. */
export function machineKey(m: Machine) {
  const raw = Buffer.from(m.secret, "base64url");
  if (raw.length !== 32) throw new Error("Damaged worker key length.");
  return signingKeyOf(raw);
}

export function bindings(config: string): Binding[] {
  const v = files.loadJson(stateDir(config), "bindings.json");
  return v === undefined ? [] : z.array(Binding).parse(v);
}

export function bind(config: string, b: Binding): void {
  const all = bindings(config);
  const i = all.findIndex((x) => x.project === b.project && x.agent === b.agent);
  if (i >= 0) all[i] = b;
  else all.push(b);
  persist(config, "bindings.json", JSON.stringify(all));
}

/** The agent key of a role in the supervisor's scope: a reference to the machine's key. */
export function agentReference(
  config: string,
  project: string,
  agent: string,
): AgentKey | undefined {
  const m = loadMachine(config);
  if (m === undefined) return undefined;
  const b = bindings(config).find((x) => x.project === project && x.agent === agent);
  if (b === undefined) return undefined;
  const k: AgentKey = {
    server: m.server,
    server_id: m.server_id,
    project: b.project,
    project_id: b.project_id,
    agent: b.agent,
    agent_id: b.agent_id,
    device_id: b.device_id,
    store: "worker-ref",
    secret: realpathSync(config),
  };
  if (m.ca_file !== null) k.ca_file = m.ca_file;
  return k;
}

/** The machine's key behind reference `k`, while it still names a binding of this machine. */
export function referencedKey(k: AgentKey) {
  if (!isAbsolute(k.secret)) throw new Error("Worker key reference must be absolute.");
  const m = loadMachine(k.secret);
  if (m === undefined) throw new Error("Worker key reference is missing.");
  const valid = bindings(k.secret).some(
    (b) =>
      b.project === k.project &&
      b.project_id === k.project_id &&
      b.agent === k.agent &&
      b.agent_id === k.agent_id &&
      b.device_id === k.device_id,
  );
  if (!valid || m.server !== k.server || m.server_id !== k.server_id) {
    throw new Error("Worker key reference does not match this role identity.");
  }
  return machineKey(m);
}

setWorkerKey(referencedKey);
