/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A machine as it was before the agent catalog (crates/hmu/tests/
// cli_agents_flow/stand.rs): role recipes that start `claude -p` (build) and
// `codex exec` (review), a models file and a routing file. Beside the old
// programs, fake ACP adapters (`claude-agent-acp`, `codex-acp`) that log what
// they are asked and do the work of any role. The old programs only leave a
// mark if they are run.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, policyFor, shopRepo } from "./runner-support.ts";
import { web } from "./worker-team-support.ts";

type Json = Record<string, unknown>;

/** Role, recipe agent, tool label, model, family. */
export const ROLES: [string, string, string, string, string][] = [
  ["shape", "planner", "local", "local", "planning"],
  ["build", "builder", "claude", "sonnet", "anthropic"],
  ["review", "reviewer", "codex", "gpt-6-luna", "openai"],
  ["queue", "lander", "local", "local", "landing"],
  ["chat", "host", "local", "local", "chatting"],
];

/** The fake ACP adapter: it logs each option set and each prompt's role, and does that role's work. */
const ACP = `import { appendFileSync, writeFileSync } from "node:fs";
const NAME = @NAME@, MODELS = @MODELS@, LOG = @LOG@;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const note = (what) => appendFileSync(LOG, JSON.stringify({ ...what, agent: NAME }) + "\\n");
const options = [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: MODELS[0],
    options: MODELS.map((m) => ({ value: m, name: m })) },
  { id: "effort", name: "Thinking", category: "thought_level", type: "select", currentValue: "medium",
    options: ["low", "medium", "high"].map((e) => ({ value: e, name: e })) },
];
let cwd = ".";
const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim() === "") continue;
    const m = JSON.parse(line);
    const id = m.id;
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [],
        agentInfo: { name: NAME, version: "9.9.9" } } });
    } else if (m.method === "session/new") {
      cwd = m.params.cwd;
      send({ jsonrpc: "2.0", id, result: { sessionId: "s1", configOptions: options } });
    } else if (m.method === "session/set_config_option") {
      note({ set: [m.params.configId, m.params.value] });
      send({ jsonrpc: "2.0", id, result: { configOptions: options } });
    } else if (m.method === "session/prompt") {
      let role = "build";
      if (process.env.HMU_SHAPE_RESULT) {
        role = "shape";
        writeFileSync(process.env.HMU_SHAPE_RESULT, JSON.stringify({ kind: "draft", spec: "Deliver one file.",
          assumptions: [], tickets: [{ title: "Deliver file", profile: "web",
            criteria: ["delivered.txt says agents flow"] }] }));
      } else if (process.env.HMU_RUN_VERDICT) {
        role = "review";
        writeFileSync(process.env.HMU_RUN_VERDICT, JSON.stringify({ criteria: [{ id: "c1", outcome: "met" }] }));
      } else {
        writeFileSync(cwd + "/delivered.txt", "agents flow\\n");
      }
      note({ prompt: role });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } } } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    } else if (id !== undefined && m.method) {
      send({ jsonrpc: "2.0", id, result: {} });
    }
  }
}
`;

function executable(path: string, text: string): string {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
}

/** Where the fake adapters log, and where an old program marks that it ran. */
export const acpLog = (h: Harness) => join(h.dir, "acp.log");
export const oldRan = (h: Harness) => join(h.dir, "old-program-ran");

/** The lines the fake adapters logged. */
export const logged = (h: Harness): Json[] =>
  existsSync(acpLog(h))
    ? readFileSync(acpLog(h), "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Json)
    : [];

/** The old programs and, beside them, the fake ACP adapters: the folder. */
function programs(h: Harness): string {
  const bin = join(h.dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const old of ["claude", "codex"]) {
    // `codex app-server`, which reads the OpenAI week, finds none.
    executable(
      join(bin, old),
      `#!/bin/sh\ncase "$1" in app-server) exit 1 ;; esac\necho "${old} $*" >> '${oldRan(h)}'\nexit 1\n`,
    );
  }
  for (const [name, models] of [
    ["claude-agent-acp", ["claude-sonnet-5-5", "claude-opus-5-5"]],
    ["codex-acp", ["gpt-6-luna"]],
  ] as const) {
    const script = join(h.dir, `${name}.ts`);
    writeFileSync(
      script,
      ACP.replace("@NAME@", JSON.stringify(name))
        .replace("@MODELS@", JSON.stringify(models))
        .replace("@LOG@", JSON.stringify(acpLog(h))),
    );
    executable(join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  }
  return bin;
}

const readJson = (h: Harness, path: string) =>
  JSON.parse(readFileSync(join(h.configDir(), path), "utf8")) as Json;

function write(h: Harness, path: string, value: unknown): void {
  const p = join(h.configDir(), path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(value));
}

/** The old models and routing files of the machine. */
function oldFiles(h: Harness, bin: string): void {
  const m = (id: string, text: string, i: number, o: number) => ({
    id,
    description: text,
    usd_per_million_tokens: { input: i, output: o },
  });
  const models = join(h.dir, "models.json");
  writeFileSync(
    models,
    JSON.stringify({
      efforts: ["low", "medium", "high"],
      effort_descriptions: { low: "Mechanical.", medium: "Ordinary.", high: "Subtle." },
      tools: {
        claude: {
          family: "anthropic",
          models: {
            sonnet: m("claude-sonnet-5-5", "Everyday Claude.", 3.0, 15.0),
            opus: m("claude-opus-5-5", "Strong Claude.", 5.0, 25.0),
          },
        },
        codex: {
          family: "openai",
          models: { "gpt-6-luna": m("gpt-6-luna", "Small OpenAI.", 0.5, 2.0) },
        },
      },
    }),
  );
  writeFileSync(
    join(h.configDir(), "worker/routing.json"),
    JSON.stringify({
      models,
      codex: join(bin, "codex"),
      floor: { codex: 0.05 },
      parallel: { max: 3, tools: { codex: 1 } },
    }),
  );
}

/** Project shop with its five roles' recipes imported here, no catalog yet; the team adopted. */
export async function stand(h: Harness): Promise<string> {
  const bin = programs(h);
  const origin = await shopRepo(h, join(bin, "claude"), [["/usr/bin/true"]]);
  for (const [name, role] of [
    ["planner", "coordinator"],
    ["reviewer", "reviewer"],
    ["lander", "queue"],
    ["host", "chat-host"],
  ] as const) {
    await ok(h, ["-p", "shop", "agent", "new", name, "--roles", role]);
    await ok(h, ["agent", "enroll", `shop/${name}`]);
  }
  policyFor(h, "planner", agent(h.dir, "plan", "exit 41"));
  policyFor(h, "reviewer", join(bin, "codex"));
  const lander = readJson(h, "agents/shop/lander.json");
  const profile = JSON.parse(
    await ok(h, ["-p", "shop", "--json", "profile", "show", "web"]),
  ) as Json;
  write(h, "queue/shop/lander.json", {
    agent_id: lander.agent_id,
    repo: "web",
    url: origin,
    base: "main",
    profiles: { web: { rev: profile.rev, sha256: profile.sha256 } },
    git_env: ["HOME", "PATH"],
  });
  const chat = agent(h.dir, "chat", "exit 42");
  write(h, "host/shop/host.json", {
    agent_id: readJson(h, "agents/shop/host.json").agent_id,
    command: [chat],
    cwd: h.dir,
    env: ["PATH"],
    timeout_s: 10,
  });
  await ok(h, ["worker", "enroll", "--name", "flow-mac"]);
  oldFiles(h, bin);
  for (const [role, name, tool, model, family] of ROLES)
    await ok(h, [
      "worker",
      "import",
      "--role",
      role,
      "--from",
      `shop/${name}`,
      "--tool",
      tool,
      "--model",
      model,
      "--family",
      family,
    ]);
  await ok(h, ["worker", "trust", "folder", h.dir]);
  const file = join(h.dir, "checks.json");
  writeFileSync(
    file,
    JSON.stringify({ checks: [["/usr/bin/true"]], timeout_s: profile.timeout_s }),
  );
  await ok(h, ["worker", "trust", "template", "web", "--file", file]);
  await ok(h, ["worker", "report"]);
  const argv = ["worker", "adopt", "shop", "--repo", "web", "--template", "web", "--group", "dev"];
  for (const [role, name] of ROLES) argv.push("--adopt", `${role}=${name}`);
  await ok(h, argv);
  return origin;
}

/** The machine's catalog on the web: its path and what it shows. */
export async function catalog(h: Harness): Promise<[string, Json]> {
  const path = `/v1/me/workers/${readJson(h, "worker/machine.json").worker_id}/agents`;
  return [path, await web(h, "GET", path)];
}

export function named(c: Json, name: string): Json {
  const a = (c.agents as Json[]).find((x) => x.name === name);
  if (a === undefined) throw new Error(`no agent ${name}: ${JSON.stringify(c)}`);
  return a;
}

/** Edit agent `name` on the web as `change` says: the catalog after it. */
export async function edit(h: Harness, name: string, change: (a: Json) => void): Promise<Json> {
  const [path, c] = await catalog(h);
  const body = { ...named(c, name) };
  for (const k of ["digest", "approval", "command_rev", "position", "protocol"]) delete body[k];
  change(body);
  body.if_rev = c.rev;
  return web(h, "PUT", `${path}/${name}`, body);
}

export const step = async (h: Harness) => {
  await ok(h, ["worker", "run", "--once"]);
};

export const ticketOf = (h: Harness) => web(h, "GET", "/v1/projects/shop/requests/site/tickets/1");
