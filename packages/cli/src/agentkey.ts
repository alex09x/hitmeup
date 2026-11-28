/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent's identity on this machine (crates/hmu/src/agentkey.rs): its
// device key and canonical ids, and the cached session token.
//
// - `<config dir>/agents/<project>/<agent>.json` (0600, in a 0700 dir): the
//   `file` key store. The address (`shop/builder`) is resolved once at
//   enrollment to the server's id and the canonical ids, so renaming them
//   never redirects the key.
// - `<config dir>/sessions/<agent_id>.json` (0600): the current session token
//   and its expiry.

import {
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  randomBytes,
  sign as signBytes,
} from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import { type FileLock, lock, tryLock } from "./lock.ts";

/** An enrolled agent device. */
export const AgentKey = z.object({
  /** Server origin. */
  server: z.string(),
  /** The server's id (pinned). */
  server_id: z.string(),
  /** Project as typed at enrollment, and its canonical id. */
  project: z.string(),
  project_id: z.string(),
  /** Agent as typed at enrollment, and its canonical id. */
  agent: z.string(),
  agent_id: z.string(),
  /** This machine's device id. */
  device_id: z.string(),
  /** `file`. */
  store: z.string(),
  /** The ed25519 secret key (32 bytes, base64url). Never leaves this file. */
  secret: z.string(),
  /** Extra root CA for the server. */
  ca_file: z.string().optional(),
});
export type AgentKey = z.infer<typeof AgentKey>;

/** A cached session. */
export const SessionCache = z.object({
  token: z.string(),
  session_id: z.string(),
  alias: z.string(),
  /** The session's generation (a renewal is signed for it). */
  generation: z.number().int().default(0),
  /** Unix ms. */
  expires_at: z.number().int(),
});
export type SessionCache = z.infer<typeof SessionCache>;

const lower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** `project/agent`, lower-cased, as a key. */
export const address = (project: string, agent: string): [string, string] => [
  lower(project.replace(/^#+/, "")),
  lower(agent.replace(/^@+/, "")),
];

/** Split `shop/builder` (or `@shop/builder`). */
export function parseAddress(s: string): [string, string] | undefined {
  const rest = s.replace(/^@+/, "");
  const slash = rest.indexOf("/");
  if (slash < 0) return undefined;
  const p = rest.slice(0, slash);
  const a = rest.slice(slash + 1);
  return p !== "" && a !== "" && !a.includes("/") ? address(p, a) : undefined;
}

const keyDir = (dir: string, project: string) => join(dir, "agents", project);

// PKCS #8 of an ed25519 key holds the 32-byte seed after this prefix.
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** A fresh device key seed. */
export const generate = () => new Uint8Array(randomBytes(32));

/** The signing key of a 32-byte seed. */
export const signingKeyOf = (seed: Uint8Array): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });

/** Base64url of the raw public key. */
export const publicKey = (key: KeyObject) =>
  createPublicKey(key).export({ format: "jwk" }).x as string;

/** Base64url signature of `msg`. */
export const sign = (key: KeyObject, msg: string) =>
  signBytes(null, Buffer.from(msg), key).toString("base64url");

/** How a key the worker holds (`store: worker-ref`) is read; set by the worker's state module. */
let workerKey: (k: AgentKey) => KeyObject = () => {
  throw new Error("a worker-held key is read only inside the worker");
};
export const setWorkerKey = (f: (k: AgentKey) => KeyObject) => {
  workerKey = f;
};

/** The signing key of `k`. */
export function signingKey(k: AgentKey): KeyObject {
  if (k.store === "worker-ref") return workerKey(k);
  const raw = Buffer.from(k.secret, "base64url");
  // Strict: only the exact 32-byte encoding, as Rust's decoder takes it.
  if (raw.length !== 32 || raw.toString("base64url") !== k.secret) {
    throw new Error("damaged agent key: not 32 bytes of base64url");
  }
  return signingKeyOf(raw);
}

/** Base64url of a seed, as the key file keeps it. */
export const secretOf = (seed: Uint8Array) => Buffer.from(seed).toString("base64url");

/** Save a key (0600, atomically; the parent directories are private too). */
export function save(dir: string, k: AgentKey): void {
  const [p, a] = address(k.project, k.agent);
  files.save(keyDir(dir, p), `${a}.json`, JSON.stringify(k, null, 2));
}

function loadFile<T>(path: string, schema: z.ZodType<T>): T | undefined {
  const dir = join(path, "..");
  const v = files.loadJson(dir, path.slice(dir.length + 1));
  if (v === undefined) return undefined;
  const r = schema.safeParse(v);
  if (!r.success) throw new Error(`${path} is damaged: ${r.error.message}`);
  return r.data;
}

/** The key for `project/agent`, if enrolled here. */
export function load(dir: string, project: string, agent: string): AgentKey | undefined {
  const [p, a] = address(project, agent);
  return loadFile(join(keyDir(dir, p), `${a}.json`), AgentKey);
}

const pendingPath = (dir: string, project: string, agent: string) => {
  const [p, a] = address(project, agent);
  return join(keyDir(dir, p), `${a}.pending.json`);
};

/**
 * Reserve an enrollment: the new key goes to `<agent>.pending.json` before
 * the code is spent, created exclusively (0600), so a lost reply or a failed
 * save never loses the only copy of the key, and two enrollments cannot
 * overwrite each other's. Throws EEXIST when one is in progress or unfinished.
 */
export function savePending(dir: string, k: AgentKey): void {
  const [p] = address(k.project, k.agent);
  files.createDir(join(dir, "agents"));
  files.createDir(keyDir(dir, p));
  const path = pendingPath(dir, k.project, k.agent);
  const fd = openSync(path, "wx", 0o600);
  try {
    const body = Buffer.from(JSON.stringify(k, null, 2));
    for (let at = 0; at < body.length; ) at += writeSync(fd, body, at);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw e;
  }
  closeSync(fd);
}

/** The pending enrollment of `project/agent`, if any. */
export const loadPending = (dir: string, project: string, agent: string) =>
  loadFile(pendingPath(dir, project, agent), AgentKey);

/** Forget a pending enrollment (it finished, or the server refused it). */
export const dropPending = (dir: string, project: string, agent: string) =>
  rmSync(pendingPath(dir, project, agent), { force: true });

/**
 * Put a revoked key aside (`<agent>.revoked-<device>.json`, never deleted)
 * and forget its cached session, so the agent can enroll again.
 */
export function archive(dir: string, k: AgentKey): string {
  const [p, a] = address(k.project, k.agent);
  const from = join(keyDir(dir, p), `${a}.json`);
  const to = join(keyDir(dir, p), `${a}.revoked-${k.device_id}.json`);
  try {
    renameSync(from, to);
  } catch (e) {
    throw new Error(`cannot move ${from}: ${(e as Error).message}`);
  }
  rmSync(join(dir, "sessions", `${k.agent_id}.json`), { force: true });
  return to;
}

/**
 * The enrollment lock of `project/agent` on this machine, held for the whole
 * of one enroll; undefined if another enrollment holds it.
 */
export function enrollLock(dir: string, project: string, agent: string): FileLock | undefined {
  const [p, a] = address(project, agent);
  files.createDir(join(dir, "agents"));
  files.createDir(keyDir(dir, p));
  return tryLock(join(keyDir(dir, p), `${a}.enroll.lock`));
}

/** The session lock of an agent: one process at a time reads, renews and writes its session. */
export function sessionLock(dir: string, agentId: string): Promise<FileLock> {
  files.createDir(join(dir, "sessions"));
  return lock(join(dir, "sessions", `${agentId}.lock`));
}

/** The cached session of an agent; undefined when missing or unreadable. */
export function loadSession(dir: string, agentId: string): SessionCache | undefined {
  try {
    return loadFile(join(dir, "sessions", `${agentId}.json`), SessionCache);
  } catch {
    return undefined;
  }
}

/** Cache a session (0600). */
export function saveSession(dir: string, agentId: string, s: SessionCache): void {
  files.save(join(dir, "sessions"), `${agentId}.json`, JSON.stringify(s, null, 2));
}
