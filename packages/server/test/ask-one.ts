/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Helpers of the end-to-end ask test: two projects on ONE server, linked
// through the signed federation path (the same path two servers use), and
// agents of B (a planner and a builder) that claim through the real API.

import { code, create, enroll, key } from "./agent.ts";
import type { Peer } from "./ask-fed.ts";
import { accept, invite, listenFed } from "./fed-support.ts";
import { allowed, ready, tokenOf } from "./runs.ts";
import { testServer } from "./support.ts";
import type { Json } from "./team.ts";
import { call, ok, type Team, team } from "./team.ts";

/** A path of the project API of team `t`. */
const at = (t: Team, rest: string) => `/v1/projects/${t.name}${rest}`;

/** `shop` (A, Ticket site#1 Ready, a builder of its own) and `shopb` (B), linked, on one server. */
export async function onePair(): Promise<{
  a: Peer;
  b: Peer;
  profile: Json;
  builderA: string;
}> {
  const srv = testServer();
  const url = listenFed(srv);
  const a = { ...(await team(srv, "shop")), url };
  const b = { ...(await team(srv, "shopb")), url };
  await ok(accept(b, { code: await invite(a, a.alex) }));
  const profile = await ready(a);
  const builderA = await tokenOf(a, await device(a, "builder", ["builder"], 11));
  return { a, b, profile, builderA };
}

/** An agent `name` with `roles`, seated in #ops of `t`, one device enrolled and allowed to run. */
export async function device(t: Team, name: string, roles: string[], seed: number) {
  await ok(create(t, t.alex, { name, roles }));
  const d = await enroll(t.srv, t.name, name, await code(t, t.alex, name), key(seed));
  await ok(call(t.srv, "PUT", at(t, `/groups/ops/members/${name}`), t.alex, { role: "member" }));
  await ok(call(t.srv, "PUT", at(t, `/runners/${name}/${d.device_id}`), t.alex, {}));
  return d;
}

/** B gets repository `web` with profile `web`, a planner and a builder: their tokens and what they may run. */
export async function agentsOfB(
  b: Team,
): Promise<{ planner: string; builder: string; list: unknown }> {
  const repo = {
    url: "/srv/git/web.git",
    base: "main",
    author: { name: "Test Owner", email: "owner@example.org" },
  };
  await ok(call(b.srv, "PUT", at(b, "/repos/web"), b.alex, repo));
  const profile = await ok(
    call(b.srv, "PUT", at(b, "/profiles/web"), b.alex, { repo: "web", checks: [["true"]] }),
  );
  return {
    planner: await tokenOf(b, await device(b, "planner", ["coordinator"], 21)),
    builder: await tokenOf(b, await device(b, "builder", ["builder"], 22)),
    list: allowed(profile),
  };
}

/** The planner of B claims the Request: its handoff. */
export const shapeClaim = (b: Team, who: string, k: string, list: unknown) =>
  ok(call(b.srv, "POST", at(b, "/shape-runs/claim"), who, { key: k, allowed: list }));

/** A builder claims a Ready Ticket of `t`: its handoff. */
export const runClaim = (t: Team, who: string, k: string, list: unknown) =>
  ok(call(t.srv, "POST", at(t, "/runs/claim"), who, { key: k, machine: "studio", allowed: list }));

/** B's Request `code` is shaped, has a spec and a Ticket, and the Ticket is Ready. */
export async function readyInB(b: Team, code: string): Promise<void> {
  const base = at(b, `/requests/${code}`);
  const rev = async () => (await ok(call(b.srv, "GET", base, b.alex))).rev;
  const move = async (to: string) =>
    ok(call(b.srv, "POST", `${base}/move`, b.alex, { to, if_rev: await rev() }));
  // A planner's claim has already taken the Request into shaping.
  if ((await ok(call(b.srv, "GET", base, b.alex))).state === "inbox") await move("shaping");
  await ok(
    call(b.srv, "PUT", `${base}/spec`, b.alex, {
      spec: "Goal: the API.\nNon-goals: more.",
      if_rev: await rev(),
    }),
  );
  await move("building");
  await ok(
    call(b.srv, "POST", `${base}/tickets`, b.alex, {
      title: "Add the route",
      criteria: ["it answers"],
      profile: "web",
    }),
  );
  const t1 = `${base}/tickets/1`;
  const tr = (await ok(call(b.srv, "GET", t1, b.alex))).rev;
  await ok(call(b.srv, "POST", `${t1}/move`, b.alex, { to: "ready", if_rev: tr }));
}
