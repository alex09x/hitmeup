/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shaping in tests (hitmeup-server tests/work_queue/shape.rs helpers).

import { code, create, type Device, enroll, key } from "./agent.ts";
import { post, seat, send } from "./board.ts";
import { tokenOf } from "./runs.ts";
import { type Json, ok, type Team } from "./team.ts";

/** An agent `name` with the `coordinator` role, seated in #ops and allowed to run. */
export async function coordinatorDevice(t: Team, name: string, seed: number): Promise<Device> {
  await ok(create(t, t.alex, { name, roles: ["coordinator"] }));
  const d = await enroll(t.srv, t.name, name, await code(t, t.alex, name), key(seed));
  await seat(t, name);
  await ok(send(t, "PUT", t.alex, `/runners/${name}/${d.device_id}`, {}));
  return d;
}

/** [`coordinatorDevice`]: its session token. */
export const coordinator = async (t: Team, name: string, seed: number) =>
  tokenOf(t, await coordinatorDevice(t, name, seed));

export const ask = (t: Team, who: string, k: string, list: unknown) =>
  post(t, who, "/shape-runs/claim", { key: k, allowed: list });

export const finish = (t: Team, who: string, h: Json, k: string, result: Json) => {
  const run = h.run as Json;
  return post(t, who, `/shape-runs/${String(run.id)}/end`, { ...result, key: k, fence: run.fence });
};

export const report = (result: Json): Json => ({ shape: { base_sha: "a".repeat(40), result } });

export const draft = () =>
  report({
    kind: "draft",
    spec: "Write the landing page.",
    assumptions: ["It uses plain text."],
    tickets: [
      { title: "Make it", criteria: ["It opens."], profile: "web" },
      { title: "Link it", criteria: ["The link opens."], profile: "web", blocked_by: [1] },
    ],
  });
