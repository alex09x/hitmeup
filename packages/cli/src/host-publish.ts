/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One network step of settling a hosted run's answer (storing its full
// text, the reply, the ack) while the server may be away or the session's
// token refused (crates/hmu/src/host_publish.rs). The step is tried again
// with the same request, never before the session and the message's lease
// are this host's again, until the server answers it, the host is stopped,
// or the message is no longer this host's.

import { type Client, ClientError } from "@hitmeup/client";
import type { OwnSession } from "./agent.ts";
import { type Env, EXIT_AUTH } from "./env.ts";
import { Failure } from "./failure.ts";
import { again, LOST } from "./host-lease.ts";
import { nextWait, passing, transient } from "./host-reply.ts";
import type { Stop } from "./host-stop.ts";

/** A refusal of a step: a client error or a failure. */
export type Refusal = ClientError | Failure;

const away = (e: Refusal) => (e instanceof ClientError ? transient(e) : passing(e));
const signedOut = (e: Refusal) => (e instanceof ClientError ? e.isAuth : e.code === EXIT_AUTH);

/** A step's result: its value, or the refusal it ended with. */
export type Got<T> = { ok: true; value: T } | { ok: false; error: Refusal };

/** How a retried step ended. */
export type Done<T> =
  /** The server's answer (a refusal too). */
  | { kind: "got"; got: Got<T> }
  /** The host was stopped while it waited. */
  | { kind: "stopped" }
  /** The server is away and this host does not wait (`--once`). */
  | { kind: "away" }
  /** The time the step may be tried in is over. */
  | { kind: "late" }
  /** Acked meanwhile by another session of the agent. */
  | { kind: "acked" }
  /** The message is no longer this host's (the why). */
  | { kind: "lost"; why: string }
  /** The sign-in was refused (a revoked device, a paused agent): the host ends with it. */
  | { kind: "failed"; failure: Failure };

async function attempt<T>(op: (c: Client) => Promise<T>, c: Client): Promise<Got<T>> {
  try {
    return { ok: true, value: await op(c) };
  } catch (e) {
    if (e instanceof ClientError || e instanceof Failure) return { ok: false, error: e };
    throw e;
  }
}

/**
 * Run `op` for message `id` as this host's session. A server that is away
 * is waited out (never with `once`); a refused token is answered once by
 * signing in again with the device key. After either, no new try before
 * `again` says the lease is this session's; none past `until` (a
 * `performance.now()` time).
 */
export async function retried<T>(
  env: Env,
  own: OwnSession,
  [stop, once, until]: [Stop, boolean, number | undefined],
  ids: [string, string],
  what: string,
  op: (c: Client) => Promise<T>,
): Promise<Done<T>> {
  const late = () => until !== undefined && performance.now() >= until;
  let wait: number | undefined;
  let resigned = false;
  for (;;) {
    if (stop.isSet) return { kind: "stopped" };
    if (late()) return { kind: "late" };
    const r: Got<T> = await attempt(op, own.client);
    const refused: boolean = !resigned && !r.ok && signedOut(r.error);
    if (!r.ok && away(r.error) && !once) {
      if (wait === undefined)
        env.out(`the server is not reachable (${r.error.message}); ${what} waits\n`);
    } else if (!refused) {
      return { kind: "got", got: r };
    }
    // `force`: the token was refused, so the next step signs in again
    // whatever its age; owed until a sign-in worked.
    let force: boolean = refused;
    let pause: boolean = !refused;
    for (;;) {
      if (pause) {
        wait = nextWait(wait);
        if (await stop.sleep(env.sleep(wait))) return { kind: "stopped" };
      }
      if (late()) return { kind: "late" };
      pause = true;
      let a: Awaited<ReturnType<typeof again>>;
      try {
        a = await again(env, own, stop, ids, force);
      } catch (e) {
        if (e instanceof Failure) return { kind: "failed", failure: e };
        throw e;
      }
      if (a.kind === "ready") {
        resigned ||= force;
        break;
      }
      if (a.kind === "stopped") return { kind: "stopped" };
      if (a.kind === "down") {
        if (once) return { kind: "away" };
        resigned ||= force && a.signed;
        force &&= !a.signed;
        continue;
      }
      if (a.kind === "refused") {
        if (force || resigned) return { kind: "failed", failure: a.failure };
        force = true;
        pause = false;
        continue;
      }
      if (a.kind === "acked") return { kind: "acked" };
      return { kind: "lost", why: a.why };
    }
  }
}

/** What a retried step that did not succeed says. */
export function why<T>(d: Done<T>): string {
  switch (d.kind) {
    case "got":
      return d.got.ok ? "" : d.got.error.message;
    case "stopped":
      return "the host was stopped";
    case "away":
      return "the server is not reachable";
    case "late":
      return "the time to send it again is over";
    case "acked":
      return `${LOST}: it was handled elsewhere`;
    case "lost":
      return `${LOST}: ${d.why}`;
    case "failed":
      return d.failure.message;
  }
}
