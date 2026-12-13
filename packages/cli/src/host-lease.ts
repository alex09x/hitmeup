/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A hosted agent's session and a message's lease (crates/hmu/src/host_lease.rs):
// signed in again when its token is refused, the lease renewed while a run
// goes on and taken again after the server was away; when it can't be held
// the run is told why.

import { type Client, ClientError, messages } from "@hitmeup/client";
import { agentApi, OwnSession } from "./agent.ts";
import { type Env, EXIT_AUTH } from "./env.ts";
import type { Failure } from "./failure.ts";
import type { Item } from "./hook-scan.ts";
import { nextWait, passing, transient } from "./host-reply.ts";
import type { Stop } from "./host-stop.ts";
import { str } from "./json.ts";
import { laneRuntime } from "./worker-lanes.ts";

/** How a run stopped for a lost lease begins. */
export const LOST = "the lease was lost";

/**
 * How long a taken lease surely holds (ms): it holds 10 minutes; three are
 * left for what may be in flight when the time is up.
 */
export const HOLD_MS = 420_000;

const now = () => performance.now();

/** The host's session for `addr`, waiting for a server that is not up yet (unless `once`); undefined: stopped. */
export async function openHost(
  env: Env,
  addr: string,
  once: boolean,
  stop: Stop,
): Promise<OwnSession | undefined> {
  const runtime = laneRuntime();
  let wait: number | undefined;
  for (;;) {
    try {
      if (runtime?.session !== undefined) return runtime.session;
      const own = await OwnSession.open(env, addr, "host");
      if (runtime !== undefined) runtime.session = own;
      return own;
    } catch (e) {
      const f = e as Failure;
      if (!(f.code !== undefined && passing(f)) || once) throw e;
      if (wait === undefined) env.out(`the server is not reachable (${f.message}); trying again\n`);
      wait = nextWait(wait);
      if (await stop.sleep(env.sleep(wait))) {
        env.out("stopped: the host was stopped\n");
        return undefined;
      }
    }
  }
}

/** Renew the session when due; a refused token is answered by signing in again with the device key. */
export async function signedIn(env: Env, own: OwnSession): Promise<void> {
  try {
    await own.fresh(env);
  } catch (e) {
    if ((e as Failure).code !== EXIT_AUTH) throw e;
    await own.recover("host");
  }
}

/** The enrollment check precedes Runner.run's usual session recovery. */
export async function runnerEnrollment(env: Env, own: OwnSession, path: string): Promise<unknown> {
  const lane = laneRuntime();
  if (lane !== undefined) await signedIn(env, own);
  try {
    return await own.client.call("GET", path);
  } catch (e) {
    if (lane === undefined || agentApi(e).code !== EXIT_AUTH) throw agentApi(e);
    await own.recover("host");
    return own.client.call("GET", path).catch((error: unknown) => {
      throw agentApi(error);
    });
  }
}

/** What a failed step of a pass asks for. */
export type Step =
  | { kind: "wait"; why: string }
  | { kind: "again" }
  | { kind: "end"; failure: Failure };

/**
 * What failure `f` of a pass's step asks for. One sign-in that worked per
 * refusal in a row (`state.resigned`); a token refused right after a new
 * sign-in ends the host.
 */
export async function failed(
  own: OwnSession,
  f: Failure,
  once: boolean,
  state: { resigned: boolean },
): Promise<Step> {
  if (passing(f)) return once ? { kind: "end", failure: f } : { kind: "wait", why: f.message };
  if (f.code !== EXIT_AUTH || state.resigned) return { kind: "end", failure: f };
  try {
    await own.recover("host");
    state.resigned = true;
    return { kind: "again" };
  } catch (e) {
    const r = e as Failure;
    if (passing(r) && !once) return { kind: "wait", why: r.message };
    return { kind: "end", failure: r };
  }
}

/** Where a retry of a step for a message stands. */
export type Again =
  | { kind: "ready" }
  /** The server is away; whether the sign-in worked before it went. */
  | { kind: "down"; signed: boolean }
  | { kind: "stopped" }
  /** The token was refused at the take: sign in again first. */
  | { kind: "refused"; failure: Failure }
  | { kind: "acked" }
  | { kind: "lost"; why: string };

/**
 * Before a retry of a step for message `id`: the session renewed and the
 * lease taken again by it. With `force` the session signs in again
 * whatever its token's age. A refused sign-in still ends the host.
 */
export async function again(
  env: Env,
  own: OwnSession,
  stop: Stop,
  [project, id]: [string, string],
  force: boolean,
): Promise<Again> {
  try {
    if (force) await own.recover("host");
    else await signedIn(env, own);
  } catch (e) {
    if (passing(e as Failure)) return { kind: "down", signed: false };
    throw e;
  }
  if (stop.isSet) return { kind: "stopped" };
  try {
    const d = await messages.delivery(own.client, project, id, "take");
    return str(d, "state") === "acked" ? { kind: "acked" } : { kind: "ready" };
  } catch (e) {
    if (!(e instanceof ClientError)) throw e;
    if (transient(e)) return { kind: "down", signed: true };
    if (e.isAuth) return { kind: "refused", failure: agentApi(e) };
    return { kind: "lost", why: e.message };
  }
}

/** Whether the server says there is no such delivery (any more). */
export const gone = (e: ClientError) => e.server?.status === 404;

/** Whether another session holds the delivery. */
export const taken = (e: ClientError) => e.code === "delivery.taken";

/**
 * The first of `work` this host can take, and when that take was asked.
 * One another session holds, or one that is gone, is passed by; a server
 * that is away or a refused token ends the pass; nothing is taken after a stop
 * or once a drain was asked for.
 */
export async function takeFirst(
  c: Client,
  project: string,
  work: Item[],
  stop: Stop,
): Promise<[Item, number] | undefined> {
  for (const i of work) {
    if (stop.noNewWork) return undefined;
    // The lease holds from this take at least: timed from before it was asked.
    const asked = now();
    try {
      const d = await messages.delivery(c, project, i.id, "take");
      if (str(d, "state") !== "acked") return [i, asked];
    } catch (e) {
      if (!(e instanceof ClientError) || !(taken(e) || gone(e))) throw e;
    }
  }
  return undefined;
}

/**
 * Keep the lease of message `id`, taken at `takenAt`, while it runs. The
 * session is checked every `everyMs / 3` and the lease taken again every
 * `everyMs`. When it can't be held, the returned why is set. A server that
 * is away is no lost lease while the lease still holds (HOLD_MS since it
 * was last taken). It stops when `done` resolves, only between steps, so a
 * renewal in flight always completes and its new token is never lost.
 */
export async function keepLease(
  env: Env,
  own: OwnSession,
  [project, id]: [string, string],
  [everyMs, takenAt]: [number, number],
  done: Promise<void>,
  beat: (c: Client) => void,
): Promise<string | undefined> {
  const tick = everyMs / 3;
  let finished = false;
  done.then(() => {
    finished = true;
  });
  let last = takenAt;
  for (;;) {
    await Promise.race([done, Bun.sleep(tick)]);
    if (finished) return undefined;
    let away: string | undefined;
    try {
      await own.fresh(env);
    } catch (e) {
      const f = e as Failure;
      if (!passing(f)) return `${LOST}: ${f.message}`;
      away = f.message;
    }
    if (away === undefined) {
      // Still running, said with the session's current client.
      beat(own.client);
      if (now() - last < everyMs) continue;
      const asked = now();
      try {
        const d = await messages.delivery(own.client, project, id, "take");
        if (str(d, "state") === "acked") return `${LOST}: it was handled elsewhere`;
        last = asked;
        continue;
      } catch (e) {
        if (!(e instanceof ClientError)) throw e;
        if (!transient(e)) return `${LOST}: ${e.message}`;
        away = e.message;
      }
    }
    if (now() - last >= HOLD_MS) return `${LOST}: not renewed in time (${away})`;
  }
}
