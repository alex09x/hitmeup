/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine's old files brought into its agent catalog
// (crates/hmu/src/worker_migrate.rs, worker_migrate_adapter.rs,
// worker_migrate_send.rs and route_models.rs). The tool a recipe fixed
// (Claude Code, Codex) becomes one ordinary agent over ACP, whatever roles
// used it; its command is the ACP adapter found on this machine, never the
// recipe's `claude -p` or `codex exec`. The models file gives its models,
// prices and efforts; the routing file its weekly threshold and the limits.
// Brought to the server at a pass only when it changed; an adapter not
// found is told as not connected, and kept to be told until taken.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { type Client, ClientError, files, segment } from "@hitmeup/client";
import {
  type Agent,
  type AgentModel,
  ALIASES_MAX,
  type Catalog,
  canonicalJson,
  catalogError,
  commandDigest,
  commandError,
  type Effort,
  label,
  modelId,
  type Reason,
} from "@hitmeup/proto";
import { z } from "zod";
import { expand, loadRouting, MAX, type Routing } from "./route-config.ts";
import { tool as toolOf } from "./route-quota.ts";
import {
  agentOf,
  type Cached,
  commandRev,
  parseCatalog,
  saveCatalog,
  setHold,
} from "./worker-catalog.ts";
import { CHECK_LIMIT_MS, check } from "./worker-chat.ts";
import { apiAgents } from "./worker-migrate-api.ts";
import {
  approve,
  approved,
  loadPolicy,
  type Policy,
  type Recipe,
  type Role,
  reported,
  updatePolicy,
} from "./worker-policy.ts";
import { persist, stateDir } from "./worker-state.ts";

type Var = (k: string) => string | undefined;

// The old models file.

const text = (s: string) => s.trim() !== "" && [...s].length <= 1000 && !/\p{Cc}/u.test(s);
const Models = z.strictObject({
  efforts: z.array(z.string()),
  effort_descriptions: z.record(z.string(), z.string()),
  tools: z.record(
    z.string(),
    z.strictObject({
      family: z.string(),
      models: z.record(
        z.string(),
        z.strictObject({
          id: z.string(),
          description: z.string(),
          usd_per_million_tokens: z
            .strictObject({ input: z.number(), output: z.number() })
            .optional(),
        }),
      ),
    }),
  ),
  price_note: z.string().optional(),
});
type Models = z.infer<typeof Models>;
const EFFORTS: Effort[] = ["low", "medium", "high"];

export function loadModels(path: string): Models {
  const bad = (why: string) => new Error(`${path}: ${why}`);
  let m: Models;
  try {
    m = Models.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    throw bad((e as Error).message);
  }
  if (m.efforts.length === 0 || m.efforts.some((e) => !(EFFORTS as string[]).includes(e)))
    throw bad("efforts are only low, medium and high.");
  if (
    Object.keys(m.effort_descriptions).some((e) => !m.efforts.includes(e)) ||
    m.efforts.some((e) => !text(m.effort_descriptions[e] ?? ""))
  ) {
    throw bad("each effort needs one description, and only listed efforts have one.");
  }
  for (const [name, t] of Object.entries(m.tools)) {
    if (!label(name) || !label(t.family)) throw bad("a tool and its family are short labels.");
    const ms = Object.entries(t.models);
    if (ms.length === 0 || ms.length > 32) throw bad("a tool lists 1 to 32 models.");
    for (const [key, model] of ms) {
      const u = model.usd_per_million_tokens;
      const price =
        u === undefined ||
        [u.input, u.output].every((p) => Number.isFinite(p) && p >= 0 && p <= 1000);
      if (!label(key) || !label(model.id) || !text(model.description) || !price) {
        throw bad(
          "a model has a short name and id, a one-line description and a price of 0..1000 USD.",
        );
      }
    }
  }
  if (m.price_note !== undefined && !text(m.price_note)) throw bad("price_note is one line.");
  return m;
}

// The plan.

interface Provider {
  tool: "claude" | "codex";
  agent: string;
  adapter: string;
  family: string;
  title: string;
}
const PROVIDERS: Provider[] = [
  {
    tool: "claude",
    agent: "claude-code",
    adapter: "claude-agent-acp",
    family: "anthropic",
    title: "Claude Code",
  },
  { tool: "codex", agent: "codex", adapter: "codex-acp", family: "openai", title: "Codex" },
];

export interface Plan {
  catalog: Catalog;
  missing: Record<string, Reason>;
}

interface Old {
  role: Role;
  recipe: Recipe;
  command: string[];
}

function commandOf(r: Recipe): string[] {
  try {
    const c = (JSON.parse(readFileSync(r.source, "utf8")) as { command?: unknown }).command;
    return Array.isArray(c) && c.every((x) => typeof x === "string") ? c : [];
  } catch {
    return [];
  }
}

/** The provider of a recipe: the one its command's program is; a contradicting tool label brings neither. */
function providerOf(o: Old): Provider | undefined {
  const tool = toolOf(o.command);
  if (tool === undefined) return undefined;
  const l = toolOf([o.recipe.tool]);
  if (l !== undefined && l !== tool) return undefined;
  return PROVIDERS.find((p) => p.tool === tool);
}

function recipes(p: Policy): Old[] {
  const out: Old[] = [];
  for (const role of ["build", "review", "shape", "chat"] as Role[]) {
    const own = p.recipes[role];
    const named = Object.entries(p.named[role] ?? {})
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([, r]) => r);
    for (const recipe of [...(own ? [own] : []), ...named])
      out.push({ role, recipe, command: commandOf(recipe) });
  }
  return out;
}

function executable(p: string): boolean | undefined {
  try {
    const s = statSync(p);
    return s.isFile() ? (s.mode & 0o111) !== 0 : undefined;
  } catch {
    return undefined;
  }
}

/** The adapter's command: the one a recipe already starts, else beside a recipe's program or on the PATH. */
function adapter(
  p: Provider,
  commands: string[][],
  v: Var,
): [Agent["command"], Reason | undefined] {
  const own = commands.find(
    (c) =>
      c[0] !== undefined &&
      c[0].split("/").pop() === p.adapter &&
      commandError({ program: c[0], args: c.slice(1) }) === undefined,
  );
  const args = own?.slice(1) ?? [];
  const places: string[] = [];
  if (own !== undefined && isAbsolute(own[0] as string)) places.push(own[0] as string);
  for (const c of commands)
    if (c[0] !== undefined && isAbsolute(c[0])) places.push(join(dirname(c[0]), p.adapter));
  for (const d of (v("PATH") ?? "").split(delimiter))
    if (isAbsolute(d)) places.push(join(d, p.adapter));
  let notExecutable: Agent["command"] | undefined;
  for (const at of places) {
    const cmd = { program: at, args };
    const x = executable(at);
    if (x === true && commandError(cmd) === undefined) return [cmd, undefined];
    if (x === false) notExecutable ??= cmd;
  }
  return notExecutable !== undefined
    ? [notExecutable, "not_executable"]
    : [{ program: p.adapter, args }, "program_missing"];
}

function modelsOf(m: Models | undefined, tool: string): AgentModel[] {
  const out: AgentModel[] = [];
  for (const [key, model] of Object.entries(m?.tools[tool]?.models ?? {}).sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    const alias = key !== model.id && modelId(key) ? key : undefined;
    const known = out.find((o) => o.id === model.id);
    if (known !== undefined) {
      if (
        alias !== undefined &&
        !known.aliases.includes(alias) &&
        known.aliases.length < ALIASES_MAX
      )
        known.aliases.push(alias);
      continue;
    }
    const am: AgentModel = {
      id: model.id,
      enabled: true,
      description: model.description,
      aliases: alias !== undefined ? [alias] : [],
      gone: false,
    };
    if (model.usd_per_million_tokens !== undefined)
      am.price = {
        input_usd: model.usd_per_million_tokens.input,
        output_usd: model.usd_per_million_tokens.output,
      };
    out.push(am);
  }
  return out;
}

function agentOfProvider(
  p: Provider,
  olds: Old[],
  m: Models | undefined,
  r: Routing | undefined,
  v: Var,
): [Agent, Reason | undefined] {
  const list = modelsOf(m, p.tool);
  let fallback: string | undefined;
  for (const o of olds) {
    const id = m?.tools[p.tool]?.models[o.recipe.model]?.id ?? o.recipe.model;
    if (!modelId(id)) continue;
    if (!list.some((x) => x.id === id))
      list.push({ id, enabled: true, description: "", aliases: [], gone: false });
    fallback ??= id;
  }
  fallback ??= list[0]?.id;
  const family =
    [m?.tools[p.tool]?.family, ...olds.map((o) => o.recipe.family)].find(
      (f): f is string => f !== undefined && label(f),
    ) ?? p.family;
  const roles = olds.map((o) => o.role).filter((x, i, a) => i === 0 || a[i - 1] !== x);
  const [command, reason] = adapter(
    p,
    olds.map((o) => o.command),
    v,
  );
  const a: Agent = {
    name: p.agent,
    description: `${p.title} over ACP (${p.adapter}), brought from this machine's recipes (${roles.join(", ")}).`,
    command,
    protocol: "acp",
    family,
    enabled: true,
    position: 0,
    models: list,
    efforts: m === undefined ? [...EFFORTS] : EFFORTS.filter((e) => m.efforts.includes(e)),
  };
  const floor = r?.floor[p.tool];
  if (floor !== undefined) a.weekly_threshold = floor;
  if (fallback !== undefined) a.fallback_model = fallback;
  return [a, reason];
}

/** The catalog the machine's old files hold; none when no recipe runs an agent of a known provider. */
export function plan(config: string, v: Var): Plan | undefined {
  const policy = loadPolicy(config);
  const olds = recipes(policy);
  const routing = loadRouting(config);
  let models: Models | undefined;
  if (routing !== undefined && routing.models !== "") {
    const path = expand(routing.models, v);
    if (path === undefined) throw new Error("no home folder for the models file");
    models = loadModels(path);
  }
  const agents: [Agent, string[]][] = [];
  const missing: Record<string, Reason> = {};
  const seen = new Set<string>();
  for (const o of olds) {
    const p = providerOf(o);
    if (p === undefined || seen.has(p.tool)) continue;
    seen.add(p.tool);
    const mine = olds.filter((x) => providerOf(x)?.tool === p.tool);
    const [a, reason] = agentOfProvider(p, mine, models, routing, v);
    a.position = agents.length;
    if (reason !== undefined) missing[a.name] = reason;
    agents.push([a, mine.map((x) => x.recipe.tool)]);
  }
  const own =
    routing?.api === undefined || routing.api.agents.length === 0
      ? undefined
      : apiAgents(
          routing.api,
          (t) =>
            adapter(
              PROVIDERS.find((p) => p.agent === t) as Provider,
              olds.map((o) => o.command),
              v,
            ),
          agents.length,
        );
  if (agents.length === 0 && own === undefined) return undefined;
  const parallel = routing?.parallel;
  const perAgent: Record<string, number> = {};
  for (const [key, n] of Object.entries(parallel?.tools ?? {})) {
    const to = PROVIDERS.find((p) => p.tool === key || p.agent === key);
    const named = agents.find(([a, tools]) => to?.agent === a.name || tools.includes(key));
    if (named !== undefined && perAgent[named[0].name] === undefined) perAgent[named[0].name] = n;
  }
  Object.assign(missing, own?.missing);
  Object.assign(perAgent, own?.perAgent);
  const descriptions: Partial<Record<Effort, string>> = {};
  for (const e of EFFORTS) {
    const d = models?.effort_descriptions[e]?.trim();
    if (d !== undefined && d !== "") descriptions[e] = d;
  }
  const catalog: Catalog = {
    agents: [...agents.map(([a]) => a), ...(own?.agents ?? [])],
    concurrency: { total: parallel?.max ?? MAX, per_agent: perAgent },
    effort_descriptions: descriptions,
  };
  const why = catalogError(catalog);
  if (why !== undefined) throw new Error(`the catalog brought from this machine's recipes: ${why}`);
  return { catalog, missing };
}
