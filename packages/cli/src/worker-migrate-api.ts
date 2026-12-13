/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agents of the routing file's `api` section as catalog agents: an ACP
// agent of its tool whose command is the adapter found on this machine, with
// the API key setting (the Keychain service name, never a key), its family,
// its models and prices, enabled. Nothing of an installation is in the code;
// it all comes from the settings.

import type { Agent, AgentModel, Reason } from "@hitmeup/proto";
import type { ApiAgent, ApiConfig } from "./route-api-config.ts";

/** Finds the adapter of a tool (`claude-code` or `codex`) on this machine. */
export type FindAdapter = (tool: ApiAgent["tool"]) => [Agent["command"], Reason | undefined];

const TITLES: Record<ApiAgent["tool"], string> = { "claude-code": "Claude Code", codex: "Codex" };

function modelsOf(a: ApiAgent): AgentModel[] {
  return a.models.map((m) => {
    const out: AgentModel = { id: m.id, enabled: true, description: "", aliases: [], gone: false };
    const p = m.price;
    if (p?.input_usd !== undefined && p.output_usd !== undefined)
      out.price = { input_usd: p.input_usd, output_usd: p.output_usd };
    return out;
  });
}

/** The catalog agents of `api`, from `position` on, their parallel limits and the adapters not found. */
export function apiAgents(
  api: ApiConfig,
  find: FindAdapter,
  position: number,
): { agents: Agent[]; perAgent: Record<string, number>; missing: Record<string, Reason> } {
  const agents: Agent[] = [];
  const perAgent: Record<string, number> = {};
  const missing: Record<string, Reason> = {};
  for (const s of api.agents) {
    const [command, reason] = find(s.tool);
    const models = modelsOf(s);
    const a: Agent = {
      name: s.name,
      description: `${TITLES[s.tool]} over ACP on an API key with a dollar budget, brought from this machine's settings.`,
      command,
      protocol: "acp",
      family: s.family,
      enabled: true,
      position: position + agents.length,
      models,
      efforts: [],
      api_key: {
        keychain: s.keychain,
        budget_usd: s.budget_usd,
        ...(s.expires_at !== undefined ? { expires_at: s.expires_at } : {}),
      },
    };
    if (models[0] !== undefined) a.fallback_model = models[0].id;
    if (reason !== undefined) missing[a.name] = reason;
    perAgent[a.name] = s.parallel;
    agents.push(a);
  }
  return { agents, perAgent, missing };
}
