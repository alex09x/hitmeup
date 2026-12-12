/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Support for the tests of a Run's cost in the dollar ledger: a machine with a
// one-agent catalog (and, if asked, a routing file with an `api` section), a
// Job with a fake claude or codex program, and the agent's budget left.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent, ApiKey } from "@hitmeup/proto";
import { state } from "../src/agent-budget.ts";
import { limitKey } from "../src/limit-key.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Job } from "../src/runner-job.ts";
import { catalogAgent, machineOf, program, tmp } from "./runner-limits-support.ts";

export { program, tmp };

export const SETTING: ApiKey = { keychain: "hitmeup-test", budget_usd: 200 };
const never = new Promise<string>(() => {});

/** A catalog agent that runs on an API key; `price` is the catalog's price of its model. */
export function apiAgent(
  name: string,
  command: string[],
  price?: { input_usd: number; output_usd: number },
  key = true,
): Agent {
  const a = catalogAgent(name, "anthropic", command);
  const m = a.models[0];
  if (m !== undefined && price !== undefined) m.price = price;
  return key ? { ...a, api_key: SETTING } : a;
}

/** A machine of agent `a`, with `api` as the `api` section of its routing file if given. */
export function machine(a: Agent, api?: Record<string, unknown>) {
  const m = machineOf(a);
  if (api !== undefined) {
    mkdirSync(join(m.config, "worker"), { recursive: true });
    writeFileSync(join(m.config, "worker", "routing.json"), JSON.stringify({ api }));
  }
  return m;
}

/** The budget the agent has left, in USD. */
export const left = (config: string, a: Agent): number =>
  state(config, a.name, SETTING, Date.now()).left;

/** Claude Code's stream-json: its final result, with the cost and tokens it reports. */
export function claudeProgram(result: Record<string, unknown>, wait = 0): string {
  const line = JSON.stringify({ type: "result", subtype: "success", result: "done", ...result });
  return program("claude", `cat > /dev/null\nsleep ${wait}\necho '${line}'`);
}

/** Codex's `exec --json`: a message, then the token usage of its turn. */
export function codexProgram(usage?: Record<string, unknown>): string {
  const say = JSON.stringify({
    type: "item.completed",
    item: { id: "i1", type: "agent_message", text: "done" },
  });
  const turn = usage === undefined ? "" : JSON.stringify({ type: "turn.completed", usage });
  return program("codex", `cat > /dev/null\necho '${say}'\n${turn === "" ? "" : `echo '${turn}'`}`);
}

export const CLAUDE_ARGV = (p: string) => [p, "-p", "--output-format", "stream-json", "--verbose"];
export const CODEX_ARGV = (p: string) => [p, "exec", "--json"];

/** A Job for Run `id` billed to agent `a` with `model`; its entries go to `seen`. */
export function jobOf(
  config: string,
  a: Agent,
  model: string | undefined,
  seen: { title: string }[] = [],
  adopted?: ConstructorParameters<typeof Job>[0]["adopted"],
) {
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: ["unused"],
      protocol: "plain",
      git_env: ["PATH", "HOME"],
    }),
    "A",
    true,
  );
  return new Job({
    cfg,
    state: join(tmp(), "state"),
    addr: "shop/builder",
    handoff: { run: { id: "R1" }, repo: { name: "web" } },
    argv: [],
    limits: config,
    limit: limitKey(a),
    managed: true,
    catalog: true,
    billing: { agent: a.name, ...(model !== undefined ? { model } : {}) },
    activity: (_s, entries) => {
      for (const e of entries as { title: string }[]) seen.push(e);
    },
    cancel: never,
    ...(adopted !== undefined ? { adopted } : {}),
  });
}

/** Run `argv` once as a Run of `a` on `model`; the titles of the activity it sent. */
export async function runBilled(
  config: string,
  a: Agent,
  argv: string[],
  model: string | undefined = `${a.name}-small`,
): Promise<string[]> {
  const seen: { title: string }[] = [];
  const job = jobOf(config, a, model, seen);
  const done = await job.agent(argv, await job.fresh("tree"), "do it", 20_000, []);
  if (!done.ok()) throw new Error(`the agent failed: ${done.err}`);
  return seen.map((e) => e.title);
}
