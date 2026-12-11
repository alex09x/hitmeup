/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board in tests (hitmeup-server tests/common/board.rs).

import { bodies, call, type Json, ok, type Team } from "./team.ts";

export const BASE = "/v1/projects/shop";

const base = (t: Team) => `/v1/projects/${t.name}`;

export const get = (t: Team, who: string, path: string) =>
  ok(call(t.srv, "GET", `${base(t)}${path}`, who));

export const post = (t: Team, who: string, path: string, body: unknown) =>
  call(t.srv, "POST", `${base(t)}${path}`, who, body);

export const send = (t: Team, method: string, who: string, path: string, body: unknown) =>
  call(t.srv, method, `${base(t)}${path}`, who, body);

/** A Request `site` in #ops, written by alex. */
export const site = (t: Team) =>
  ok(
    post(t, t.alex, "/requests", {
      chat: "#ops",
      title: "Site: a landing page",
      text: "One page that says what this is.",
    }),
  );

/** Move Request `code` to `to`, as `who`, on the revision it has now. */
export async function reqMove(t: Team, who: string, code: string, to: string) {
  const rev = (await get(t, t.alex, `/requests/${code}`)).rev;
  return post(t, who, `/requests/${code}/move`, { to, if_rev: rev });
}

/** Request `site` (there already) taken to Building by alex. */
export async function building(t: Team): Promise<Json> {
  await ok(reqMove(t, t.alex, "site", "shaping"));
  const rev = (await get(t, t.alex, "/requests/site")).rev;
  await ok(
    send(t, "PUT", t.alex, "/requests/site/spec", {
      spec: "Goal: one page.\nNon-goals: a shop.",
      if_rev: rev,
    }),
  );
  return ok(reqMove(t, t.alex, "site", "building"));
}

/** A new Ticket of `site`, written by alex. */
export const ticket = (t: Team, body: unknown) =>
  ok(post(t, t.alex, "/requests/site/tickets", body));

/** Move Ticket `n` of `site` to `to`, as `who`, on the revision it has now. */
export async function go(t: Team, who: string, n: number, to: string) {
  const path = `/requests/site/tickets/${n}`;
  const rev = (await get(t, t.alex, path)).rev;
  return post(t, who, `${path}/move`, { to, if_rev: rev });
}

/** Give `name` a seat in #ops (alex, its admin, does). */
export const seat = (t: Team, name: string) =>
  ok(send(t, "PUT", t.alex, `/groups/ops/members/${name}`, { role: "member" }));

/** The bodies of thread `id`, as `who` reads it. */
export const thread = async (t: Team, who: string, id: unknown) =>
  bodies(await get(t, who, `/threads/${String(id)}`));
