/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delivery lease test helpers (hitmeup-server tests/leases.rs and
// leases_fallback.rs): an agent's runs (sessions) and the delivery verbs.

import { agent, code, type Device, enroll, grant, key, session } from "./agent.ts";
import { call, type Json, type Team } from "./team.ts";

/** A run of an agent: its session token and id. */
export interface Run {
  token: string;
  id: string;
}

/** A new session of `d`. */
export async function run(t: Team, d: Device): Promise<Run> {
  const s = await session(t.srv, d);
  return { token: String(s.token), id: String((s.session as Json).id) };
}

/** `POST …/deliveries/{id}/{verb}` as `who`. */
export const act = (t: Team, who: string, verb: string, id: unknown) =>
  call(t.srv, "POST", `/v1/projects/shop/deliveries/${String(id)}/${verb}`, who);

/** builder (owned by bob) with two runs on two machines: [run 1, run 2, the second machine]. */
export async function twoRuns(t: Team): Promise<[Run, Run, Device]> {
  const d1 = await agent(t, t.bob, "builder", 1);
  const c = await code(t, t.bob, "builder");
  const d2 = await enroll(t.srv, "shop", "builder", c, key(2));
  return [await run(t, d1), await run(t, d2), d2];
}

/** The default capabilities plus `broadcast` (`#all`). */
export const broadcaster = (t: Team, a: string) => grant(t, a, ["post", "dm", "broadcast"]);

/** The id of the message `who` sends with `body`. */
export const sentId = async (t: Team, who: string, body: unknown) =>
  String(((await t.sent(who, body)).message as Json).id);

/** The wake inbox item of message `id` for `token`. */
export async function itemOf(t: Team, token: string, id: string): Promise<Json | undefined> {
  return (await t.inbox(token, "?attention=wake")).find((d) => (d.message as Json).id === id);
}
