/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Acting as an agent (crates/hmu/src/agent.rs): signing in with the device
// key, a fresh signed challenge per session and per renewal. The harness
// config holds no secret: `hmu … --as shop/builder` finds the key on this
// machine and keeps a short session.

import { admin, type Client, ClientError } from "@hitmeup/client";
import { bindingDigest, type SessionOp, sessionMessage } from "@hitmeup/proto";
import * as keys from "./agentkey.ts";
import { type Env, EXIT_AUTH } from "./env.ts";
import { api, type Failure, fail } from "./failure.ts";
import { client, config } from "./io.ts";
import { at, int, type Json, str } from "./json.ts";
import { current } from "./worker-scope.ts";

/** Renew a cached session when less than this is left. */
export const RENEW_BEFORE_MS = 2 * 60 * 1000;

/** Unix ms of an RFC 3339 time; 0 when it cannot be read (only for expiry math). */
export function rfc3339Ms(s: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(s) ? Date.parse(s) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/** A failure while acting as an agent; a refused sign-in exits 3. */
export function agentApi(e: unknown): Failure {
  const server = e instanceof ClientError ? e.server : undefined;
  const auth =
    (e instanceof ClientError && e.isAuth) ||
    server?.code.startsWith("auth.") === true ||
    server?.code.startsWith("enroll.") === true;
  const detail = server?.message ?? (e as Error).message;
  const f = api(e);
  if (!auth) return f;
  return Object.assign(f, { code: EXIT_AUTH, message: `the agent can't sign in: ${detail}` });
}

async function agentCall<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    throw agentApi(e);
  }
}

/** A signed `/session` (open) or `/renew` body for a fresh challenge. */
export async function signed(
  c: Client,
  k: keys.AgentKey,
  label: string | undefined,
  op: SessionOp,
) {
  const ch = await agentCall(admin.agentChallenge(c, k.project_id, k.agent_id, k.device_id));
  const challenge = str(ch, "challenge");
  const msg = sessionMessage({
    serverId: k.server_id,
    projectId: k.project_id,
    agentId: k.agent_id,
    deviceId: k.device_id,
    nonce: challenge,
    expiresAt: str(ch, "expires_at"),
    bindingDigest: bindingDigest(),
    op,
  });
  const key = config(() => keys.signingKey(k));
  return { challenge, signature: keys.sign(key, msg), label: label ?? null };
}

/** The session a sign-in or renewal answered with. */
export function cache(v: Json): keys.SessionCache {
  const s = at(v, "session");
  return {
    token: str(v, "token"),
    session_id: str(s, "id"),
    alias: str(s, "alias"),
    generation: int(s, "generation"),
    expires_at: rfc3339Ms(str(v, "expires_at")),
  };
}

/** The key of `address` on this machine. */
export function keyFor(env: Env, addr: string): keys.AgentKey {
  const pa = keys.parseAddress(addr);
  if (!pa) throw fail("client.usage", "--as takes project/agent, e.g. shop/builder");
  const [p, a] = pa;
  // In the worker a role's key is the machine's, by reference.
  const held = current()?.key;
  if (held !== undefined && held.project === p && held.agent === a) return held;
  const k = config(() => keys.load(env.configDir, p, a));
  if (!k) {
    throw fail(
      "client.not_enrolled",
      `${p}/${a} isn't enrolled on this machine; run \`hmu agent enroll ${p}/${a}\``,
    );
  }
  return k;
}

/** Open a new session and cache it; the caller holds the lock. */
async function openLocked(env: Env, k: keys.AgentKey, c: Client, label?: string) {
  const body = await signed(c, k, label, { op: "open" });
  const s = cache(await agentCall(admin.openSession(c, body)));
  config(() => keys.saveSession(env.configDir, k.agent_id, s));
  return s;
}

/** An agent's client, its key and its session (token). */
export interface AsAgent {
  client: Client;
  key: keys.AgentKey;
  session: keys.SessionCache;
}

/** Open a new session for `addr` and cache it. */
export async function open(env: Env, addr: string, label?: string): Promise<AsAgent> {
  const key = keyFor(env, addr);
  const c = client(key.server, key.ca_file);
  using _ = await keys.sessionLock(env.configDir, key.agent_id);
  const session = await openLocked(env, key, c, label);
  return { client: c.withToken(session.token), key, session };
}

/**
 * A client acting as `addr`: the cached session, renewed when it is close to
 * expiry (a fresh signature), or a new one. One process at a time does this
 * per agent and re-reads the cache under the lock, so two commands never race
 * one renewal into two sessions. With `stale`, the token the server refused:
 * if another process already replaced it, that one is used; else a new sign-in.
 */
export async function clientAs(env: Env, addr: string, stale?: string): Promise<AsAgent> {
  const key = keyFor(env, addr);
  const c = client(key.server, key.ca_file);
  using _ = await keys.sessionLock(env.configDir, key.agent_id);
  const cached = keys.loadSession(env.configDir, key.agent_id);
  if (cached && cached.token !== stale) {
    if (cached.expires_at - env.now() > RENEW_BEFORE_MS) {
      return { client: c.withToken(cached.token), key, session: cached };
    }
    const op: SessionOp = {
      op: "renew",
      sessionId: cached.session_id,
      generation: cached.generation,
    };
    const body = await signed(c, key, undefined, op);
    try {
      const session = cache(await admin.renewSession(c.withToken(cached.token), body));
      config(() => keys.saveSession(env.configDir, key.agent_id, session));
      return { client: c.withToken(session.token), key, session };
    } catch {
      // The renewal failed: a new session below.
    }
  }
  const session = await openLocked(env, key, c);
  return { client: c.withToken(session.token), key, session };
}

/**
 * A session of one long-lived process (an MCP server): never cached or
 * shared with other hmu processes, so two processes are two holders. It
 * stays the same logical session while the process lives: renewed before it
 * expires (same id, next generation).
 */
export class OwnSession {
  private constructor(
    readonly key: keys.AgentKey,
    private readonly base: Client,
    private s: keys.SessionCache,
  ) {}

  /** Sign in as `addr` with a new session of this process. */
  static async open(env: Env, addr: string, label?: string): Promise<OwnSession> {
    const key = keyFor(env, addr);
    const base = client(key.server, key.ca_file);
    const body = await signed(base, key, label, { op: "open" });
    return new OwnSession(key, base, cache(await agentCall(admin.openSession(base, body))));
  }

  /** The client acting as this session. */
  get client(): Client {
    return this.base.withToken(this.s.token);
  }

  get id(): string {
    return this.s.session_id;
  }

  /** End this lane's session after its final pass. */
  async close(): Promise<void> {
    await this.client.call("DELETE", "/v1/agent-auth/session", { timeoutMs: 1500 });
  }

  /** Renew when less than RENEW_BEFORE_MS is left; a no-op before. */
  async fresh(env: Env): Promise<void> {
    if (this.s.expires_at - env.now() > RENEW_BEFORE_MS) return;
    await this.renew();
  }

  /** Renew now: same session, next generation, a fresh signature. */
  async renew(): Promise<void> {
    const op: SessionOp = {
      op: "renew",
      sessionId: this.s.session_id,
      generation: this.s.generation,
    };
    const body = await signed(this.base, this.key, undefined, op);
    this.s = cache(await agentCall(admin.renewSession(this.client, body)));
  }

  /**
   * After the server refused the token: renew if the session still lives,
   * else sign in again (a new session; its leases are gone). Only a renewal
   * the server refused leads to a new session; any other failure (the server
   * not reached, an unreadable answer: it may have gone through) is thrown to
   * be tried again, so a session that still lives never strands its leases.
   */
  async recover(label?: string): Promise<void> {
    try {
      await this.renew();
      return;
    } catch (e) {
      if ((e as Failure).code !== EXIT_AUTH) throw e;
    }
    const body = await signed(this.base, this.key, label, { op: "open" });
    this.s = cache(await agentCall(admin.openSession(this.base, body)));
  }
}
