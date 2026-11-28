/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reviews in tests (hitmeup-server tests/work_reviews.rs helpers).

import { code, create, enroll, key } from "./agent.ts";
import { seat, send } from "./board.ts";
import { allowed, claim, end, ready, runnerDevice, tokenOf } from "./runs.ts";
import { type Json, ok, type Team } from "./team.ts";

/** Set the family of `agent`'s Runner `device`. */
export const family = (t: Team, agent: string, device: string, model: string) =>
  ok(send(t, "PUT", t.alex, `/runners/${agent}/${device}`, { family: model }));

/** An agent `name` with the `reviewer` role, seated and allowed to run with `model`'s family: its token. */
export async function reviewer(t: Team, name: string, n: number, model: string): Promise<string> {
  await ok(create(t, t.alex, { name, roles: ["reviewer"] }));
  const device = await enroll(t.srv, t.name, name, await code(t, t.alex, name), key(n));
  await seat(t, name);
  await family(t, name, device.device_id, model);
  return tokenOf(t, device);
}

/** A Ready site#1, a builder of family `first` and a reviewer of family `second`. */
export async function reviewSetup(t: Team): Promise<[unknown, string, string]> {
  const list = allowed(await ready(t));
  const d = await runnerDevice(t, "builder", 1);
  await family(t, "builder", d.device_id, "first");
  const builder = await tokenOf(t, d);
  return [list, builder, await reviewer(t, "reviewer", 2, "second")];
}

export function verdict(h: Json, k: string, outcome: string): Json {
  const c = h.candidate as Json;
  return {
    fence: (h.run as Json).fence,
    key: k,
    review: {
      candidate: c.id,
      base_sha: c.base_sha,
      head_sha: c.head_sha,
      verdict: {
        criteria: [
          {
            id: "c1",
            outcome,
            reason: outcome === "not_met" ? "The main heading is missing" : null,
          },
        ],
        findings: [{ path: "index.html", line: 1, text: "Check the heading" }],
      },
    },
  };
}

export const finish = (h: Json) => `/runs/${String((h.run as Json).id)}/end`;

/** A green build of site#1 by `builder`: its hand-off. */
export async function build(
  t: Team,
  builder: string,
  list: unknown,
  c: string,
  e: string,
): Promise<Json> {
  const h = await ok(claim(t, builder, c, list));
  await ok(end(t, builder, h.run as Json, e, 0));
  return h;
}
