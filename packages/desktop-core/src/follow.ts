/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Following the event stream into the live state
// (crates/hitmeup-desktop-core/src/follow.rs): one connection at a time,
// resumed after the cursor of the same subscriptions; the subscription
// confirmed within the idle limit; after it, a `resync` change; a refusal
// thrown as the server's error. The caller reconnects after an error,
// waiting `reconnectDelay` (or the error's `retry_after_s`; `auth.*` means
// sign in again). Rust stops a follow by aborting its task; here the caller
// aborts `signal`, which closes the connection.

import { type Client, ClientError, EventStream } from "@hitmeup/client";
import { type Change, mutation, serverError } from "./live.ts";
import type { Live } from "./live-load.ts";
import { at } from "./live-rows.ts";

/** The wait before reconnect number `failures` (1, 2, 4, … 30 s), in ms. */
export const reconnectDelay = (failures: number) => Math.min(2 ** Math.min(failures, 5), 30) * 1000;

/** The longest wait a server's `retry_after_s` may ask for (ms). */
const AFTER_MAX_MS = 3_600_000;

/**
 * What to do after a failed call or connection: sign in again (the server
 * no longer takes this device's sign-in), stop (trying again cannot help: a
 * local configuration error), or try again after `ms`.
 */
export type Next =
  | { kind: "sign_in"; why: string }
  | { kind: "stop"; why: string }
  | { kind: "retry"; ms: number };

/**
 * The decision after error `e`, the `failures`-th in a row: `auth.*` means
 * sign in again; a configuration error stops; anything else is tried again
 * after the backoff, or after the server's `retry_after_s` when it asks for
 * longer (at most an hour).
 */
export function afterError(e: unknown, failures: number): Next {
  const backoff = reconnectDelay(failures);
  if (!(e instanceof ClientError)) return { kind: "retry", ms: backoff };
  if (e.isAuth) return { kind: "sign_in", why: e.message };
  if (e.kind === "config") return { kind: "stop", why: e.detail };
  const after = e.server?.retry_after_s;
  const asked = after === undefined || after === null ? 0 : Math.min(after * 1000, AFTER_MAX_MS);
  return { kind: "retry", ms: Math.max(asked, backoff) };
}

/**
 * Subscribe `subs` and wait for the server's confirmation, at most `idleMs`:
 * the names it confirmed. Heartbeats may come first; an error frame is the
 * server's refusal; anything else is a protocol error.
 */
async function subscribe(stream: EventStream, subs: readonly string[], idleMs: number) {
  const late = Symbol("late");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof late>((resolve) => {
    timer = setTimeout(() => resolve(late), idleMs);
  });
  try {
    stream.send({ subscribe: subs });
    for (;;) {
      // Errors of the stream itself come through as they are.
      const f = await Promise.race([stream.next(), deadline]);
      if (f === late) {
        throw ClientError.transport(`the subscription was not confirmed within ${idleMs} ms`);
      }
      const names = confirmed(f);
      if (names !== undefined) return names;
    }
  } finally {
    clearTimeout(timer);
  }
}

/** The names a confirmation frame `f` gives; undefined for a heartbeat; else what it refuses. */
function confirmed(f: unknown): string[] | undefined {
  if (f === undefined) {
    throw ClientError.transport("the stream closed before the subscription was confirmed");
  }
  const type = at(f, "type");
  if (type === "subscribed") {
    const names = at(f, "subscriptions");
    return (Array.isArray(names) ? names : []).filter((n): n is string => typeof n === "string");
  }
  if (type === "error") throw ClientError.fromServer(serverError(f));
  if (type !== "heartbeat") {
    throw ClientError.protocol(
      `expected the subscription's confirmation, got ${JSON.stringify(f)}`,
    );
  }
  return undefined;
}

/**
 * Open the stream (after `live`'s cursor when it was for these `subs`),
 * subscribe, say `resync`, and apply every frame until the server closes it
 * (resolves), refuses something (throws the server's error, after
 * `onChange` saw it), or fails or stays silent longer than `idleMs`, or
 * `signal` aborts (resolves). `onChange` sees each change worth a redraw.
 */
export async function follow(
  client: Client,
  live: Live,
  subs: readonly string[],
  idleMs: number,
  onChange: (c: Change) => void,
  signal?: AbortSignal,
): Promise<void> {
  live.setContext(subs);
  const stream = await EventStream.open(client, live.cursor(), idleMs);
  const stop = () => stream.close();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    if (signal?.aborted) return;
    let names: string[];
    try {
      names = await subscribe(stream, subs, idleMs);
    } catch (e) {
      // The same handling as a later refusal (an expired cursor is forgotten).
      if (e instanceof ClientError && e.server !== undefined) {
        onChange(live.apply({ type: "error", error: e.server }));
      }
      throw e;
    }
    // A new epoch: loads from before it are stale, cached chats wait for a
    // load to check them again.
    live.newEpoch();
    onChange({ kind: "subscribed", subscriptions: names });
    onChange({ kind: "resync" });
    for (;;) {
      let frame: unknown;
      try {
        frame = await stream.nextWithin(idleMs);
      } catch (e) {
        if (signal?.aborted) return;
        throw e;
      }
      if (frame === undefined) return;
      const change = live.apply(frame);
      if (change.kind === "error") {
        onChange(change);
        throw ClientError.fromServer(change.error);
      }
      if (change.kind !== "none") onChange(change);
      // An edit or a deletion is said with its identity too, whatever the
      // caches held.
      const m = mutation(frame);
      if (m !== undefined) onChange({ kind: "mutated", project: m[0], message: m[1] });
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    stream.close();
  }
}
