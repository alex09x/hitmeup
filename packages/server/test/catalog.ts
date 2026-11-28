/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A machine's agent catalog in tests (hitmeup-server
// tests/worker_agents/support.rs).

import { key } from "./agent.ts";
import type { TestServer } from "./support.ts";
import { call, type Json, ok } from "./team.ts";
import { enrollMachine, machineSession } from "./worker.ts";

export const ACP = "/usr/local/bin/claude-agent-acp";
export const IMPORT = "/v1/worker/agents/import";

/** An enrolled machine and its key seed. */
export interface Machine {
  id: string;
  seed: number;
}

export async function machineOf(s: TestServer, token: string, seed: number): Promise<Machine> {
  return { id: await enrollMachine(s, token, key(seed), `mac-${seed}`), seed };
}

/** A fresh signed session of this machine. */
export const sessionOf = (s: TestServer, m: Machine) => machineSession(s, m.id, key(m.seed));

/** `/v1/me/workers/{id}/agents` and below. */
export const agentsPath = (m: Machine, rest = "") => `/v1/me/workers/${m.id}/agents${rest}`;

/** An agent as the web sends it. */
export const agent = (name: string, program: string, args: string[]): Json => ({
  name,
  command: { program, args },
  family: "anthropic",
  description: "Builds code.",
  enabled: true,
  weekly_threshold: 0.1,
  fallback_model: "sonnet",
  models: [
    {
      id: "sonnet",
      enabled: true,
      description: "fast",
      price: { input_usd: 3.0, output_usd: 15.0 },
    },
  ],
  efforts: ["low", "medium", "high"],
});

/** `body` decided on revision `rev`. */
export const at = (rev: unknown, body: Json): Json => ({ ...body, if_rev: rev });

/** The agent of this name in a catalog view. */
export function named(catalog: Json, name: string): Json {
  const a = (catalog.agents as Json[]).find((x) => x.name === name);
  if (a === undefined) throw new Error(`no agent ${name} in ${JSON.stringify(catalog)}`);
  return a;
}

/** Create `body` on revision `rev` of the machine's catalog. */
export const create = (s: TestServer, m: Machine, token: string, rev: unknown, body: Json) =>
  ok(call(s, "POST", agentsPath(m), token, at(rev, body)));

/** What a machine's old files hold, as its migration sends it. */
export function imported(): Json {
  const a = { ...agent("claude-code", ACP, ["--verbose"]), position: 0, protocol: "acp" };
  const b = {
    ...agent("codex", "/opt/bin/codex-acp", []),
    position: 1,
    protocol: "acp",
    family: "openai",
  };
  return { agents: [a, b], concurrency: { total: 2, per_agent: { codex: 1 } } };
}
