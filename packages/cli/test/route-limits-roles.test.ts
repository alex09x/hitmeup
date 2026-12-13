/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The reported threshold and flag follow the choice's pool for each role
// (crates/hmu/src/route_limits_roles_tests.rs), and the Codex executables the
// week is read with (worker_limits_timer_tests.rs, the program order).

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { overall, verdict } from "../src/route-limits-roles.ts";
import type { Cached } from "../src/worker-catalog.ts";
import { takeSeat } from "../src/worker-lanes-util.ts";
import { programs } from "../src/worker-limits-codex.ts";
import { Policy, type Trust } from "../src/worker-policy.ts";
import { persist } from "../src/worker-state.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-limits-roles-"));

const agent = (name: string, family: string, threshold: number, program = "codex-acp"): Agent => ({
  name,
  command: { program, args: [] },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position: 0,
  models: [{ id: "gpt-6-luna", enabled: true, description: "", aliases: [], gone: false }],
  efforts: ["low", "medium", "high"],
  fallback_model: "gpt-6-luna",
  weekly_threshold: threshold,
});

/** A catalog of `agents`; the agent named `codex` may run one Run at a time. */
const cached = (agents: Agent[]): Cached => ({
  rev: 3,
  catalog: { agents, concurrency: { total: 4, per_agent: { codex: 1 } }, effort_descriptions: {} },
  awaiting: [],
  revs: {},
  unconnected: {},
});

function trust(agents: Agent[]): Trust {
  const p = Policy.parse({});
  for (const a of agents) p.trust.agents[a.name] = commandDigest(a.command, a.name);
  return p.trust;
}

test("a review is not held by a week when the family rule leaves no agent", () => {
  const d = tmp();
  const a = agent("codex-a", "openai", 0.05);
  const c = cached([a]);
  const t = trust([a]);
  // One family only: a review of a build of it goes to no agent at all, so no
  // week holds it; the other roles are held at 3 % under the 5 %.
  expect(verdict(d, c, t, "review", "codex", 0.03)).toBeUndefined();
  expect(verdict(d, c, t, "build", "codex", 0.03)).toEqual({ threshold: 0.05, paused: true });
  expect(overall(d, c, t, "codex", 0.03).paused).toBe(true);
});

test("a full agent does not give its threshold to any role", () => {
  const d = tmp();
  // The agent named `codex` has the catalog's limit of one Run at a time.
  const low = agent("codex", "openai", 0.01);
  const high = agent("codex-high", "other", 0.05);
  const c = cached([low, high]);
  const t = trust([low, high]);
  const v = (role: string) => verdict(d, c, t, role, "codex", 0.03);
  expect(v("shape")).toEqual({ threshold: 0.01, paused: false });
  // A review of an "openai" build goes to the other agent only (5 %); of
  // "other", to the low one only. The report shows the strictest.
  expect(v("review")).toEqual({ threshold: 0.05, paused: true });
  // The 1 % agent is full: only the 5 % one can take work, and 3 % is under.
  const seat = takeSeat(d, "codex", 1, 4);
  expect(seat).toBeDefined();
  expect(v("shape")).toEqual({ threshold: 0.05, paused: true });
  expect(v("review")).toEqual({ threshold: 0.05, paused: true });
});

test("the codex of the agent comes before the routing file and the PATH", () => {
  const d = tmp();
  persist(d, "routing.json", JSON.stringify({ codex: "/route/codex" }));
  const own = agent("codex-own", "openai", 0.05, "/agent/bin/codex");
  const adapter = agent("codex", "openai", 0.05);
  const p = Policy.parse({});
  p.trust.agents[own.name] = commandDigest(own.command, own.name);
  // An agent that is not allowed here is never read; the adapter is not codex.
  const all = programs(d, () => undefined, cached([own, adapter]), p);
  expect(all[0]).toBe("/agent/bin/codex");
  // A bare `codex` of an agent is the PATH's: tried before the routing file.
  expect(all.indexOf("codex")).toBeLessThan(all.indexOf("/route/codex"));
  expect(all.some((a) => a.includes("acp"))).toBe(false);
});
