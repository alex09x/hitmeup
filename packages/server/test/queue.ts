/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The landing Queue in tests (hitmeup-server tests/work_queue.rs helpers).

import { code, create, enroll, key } from "./agent.ts";
import { get, go, post, seat, send } from "./board.ts";
import { allowed, claim, end, tokenOf } from "./runs.ts";
import { type Json, ok, type Team } from "./team.ts";

/** An agent `name` enrolled as the Queue device of `web`: its session token. */
export async function queueDevice(t: Team, name: string, seed: number): Promise<string> {
  await ok(create(t, t.alex, { name }));
  const c = await code(t, t.alex, name);
  const d = await enroll(t.srv, t.name, name, c, key(seed));
  await seat(t, name);
  await ok(send(t, "PUT", t.alex, `/queue/devices/${name}/${d.device_id}`, { repo: "web" }));
  return tokenOf(t, d);
}

/** Ticket `n` built green by `who` and accepted by alex: the Ticket. */
export async function accepted(t: Team, n: number, who: string, list: unknown): Promise<Json> {
  const h = await ok(claim(t, who, `build-${n}`, list));
  await ok(end(t, who, h.run as Json, `end-${n}`, 0));
  return ok(go(t, t.alex, n, "accepted"));
}

/** A Queue claim of `web` as `who`, allowing the newest `web` profile. */
export async function take(t: Team, who: string, k: string) {
  const profile = await get(t, t.alex, "/profiles/web");
  return post(t, who, "/queue/claim", { repo: "web", key: k, allowed: allowed(profile) });
}

/** A step of entry `q` as `who`. */
export const step = (t: Team, who: string, q: Json, k: string, body: Json) =>
  post(t, who, `/queue/${String(q.id)}/step`, { ...body, key: k, fence: q.fence });

export const intent = (old: string, head: string, exit: number): Json => ({
  action: "intent",
  old: old.repeat(40),
  head: head.repeat(40),
  checks: [{ argv: ["true"], exit, secs: 1 }],
});

export const observed = (base: string, containsHead: boolean): Json => ({
  action: "observed",
  base: base.repeat(40),
  contains_head: containsHead,
});
