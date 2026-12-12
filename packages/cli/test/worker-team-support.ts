/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the worker team process tests share (crates/hmu/tests/cli_worker_team/
// support.rs and acp.rs): project shop with a role recipe for each of the
// five roles, an enrolled machine with its approvals, and a catalog of two
// fake ACP agents of two families. Neither is bound to a role; each does the
// work of the role its session is for by running that role's script in the
// test folder (`shape`, `build`, `review`, `chat`), which a test may write
// again at any time.

import { expect } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { signingString } from "@hitmeup/proto/src/worker.ts";
import { sign, signingKeyOf } from "../src/agentkey.ts";
import type { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, policy, policyFor, shopRepo } from "./runner-support.ts";

type Json = Record<string, unknown>;

export const ROLES: [string, string, string][] = [
  ["shape", "planner", "planning"],
  ["build", "builder", "building"],
  ["review", "reviewer", "reviewing"],
  ["queue", "lander", "landing"],
  ["chat", "host", "chatting"],
];

/** The worker runs on macOS; its tests run it anywhere. */
export const ANY_OS = { HMU_WORKER_ANY_OS: "1" };

export const read = (h: Harness, path: string) => readFileSync(join(h.configDir(), path));
const readJson = (h: Harness, path: string) => JSON.parse(read(h, path).toString()) as Json;

function write(h: Harness, path: string, value: unknown): void {
  const p = join(h.configDir(), path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(value));
}

/** A call to the API as alex's browser: its JSON (null when empty). */
export async function web(h: Harness, method: string, path: string, body?: unknown): Promise<Json> {
  const r = await fetch(`${h.srv.url}${path}`, {
    method,
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Cookie: h.browser.cookie,
      "Hmu-CSRF": h.browser.csrf,
    },
    ...(body !== undefined && method !== "GET" ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status}: ${text}`);
  return (text === "" ? null : JSON.parse(text)) as Json;
}

/**
 * The fake ACP adapter: it answers a session, offers one model and the
 * three efforts, and on a prompt runs the role's script in its session
 * folder; its output is the agent's message, and a failing script fails the
 * prompt.
 */
const ACP = `const DIR = @DIR@;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const options = [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "fake-model",
    options: [{ value: "fake-model", name: "Fake model" }] },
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
        agentInfo: { name: "fake-acp", version: "1.0.0" } } });
    } else if (m.method === "session/new") {
      cwd = m.params.cwd;
      send({ jsonrpc: "2.0", id, result: { sessionId: "s1", configOptions: options } });
    } else if (m.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id, result: { configOptions: options } });
    } else if (m.method === "session/prompt") {
      const role = process.env.HMU_SHAPE_RESULT ? "shape" : process.env.HMU_RUN_VERDICT ? "review"
        : cwd.split("/").at(-1).startsWith("hmu-chat-") ? "chat" : "build";
      const done = Bun.spawnSync([DIR + "/" + role], { cwd, stdout: "pipe", stderr: "pipe" });
      if (done.exitCode !== 0) {
        send({ jsonrpc: "2.0", id, error: { code: -32000,
          message: role + " exited " + done.exitCode + ": " + done.stderr.toString() } });
        continue;
      }
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1",
        update: { sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: done.stdout.toString() || "Done." } } } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    } else if (id !== undefined && m.method) {
      send({ jsonrpc: "2.0", id, result: {} });
    }
  }
}
`;

/** The catalog's agents in order, with their families. */
export const AGENTS: [string, string][] = [
  ["alpha", "anthropic"],
  ["beta", "openai"],
];

export function adapter(h: Harness, name: string): string {
  const script = join(h.dir, `fake-acp-${name}.ts`);
  writeFileSync(script, ACP.replace("@DIR@", JSON.stringify(h.dir)));
  const path = join(h.dir, `fake-acp-${name}`);
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A fake Claude stream-json agent instead of the ACP adapter: a program named
 * `claude` that the worker runs detached through its wrapper (so a drain can
 * hand it over), and that runs the role's script in its working folder, as
 * the adapter does (`shape`, `review`, else `build`). Called with anything but
 * `-p` first (a probe of the machine), it does nothing.
 */
export function streamer(h: Harness, name: string): string {
  const dir = join(h.dir, `stream-${name}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "claude");
  writeFileSync(
    path,
    `#!/bin/sh
[ "$1" = "-p" ] || exit 0
if [ -n "$HMU_SHAPE_RESULT" ]; then role=shape
elif [ -n "$HMU_RUN_VERDICT" ]; then role=review
else role=build; fi
exec '${h.dir}'/"$role" </dev/null
`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** The machine's catalog on the web. */
export const catalogPath = (h: Harness) =>
  `/v1/me/workers/${readJson(h, "worker/machine.json").worker_id}/agents`;

/** Both agents in the catalog, each allowed on the machine in the terminal; `stream`: stream-json agents, not ACP. */
export async function catalog(h: Harness, stream = false): Promise<void> {
  const path = catalogPath(h);
  for (const [name, family] of AGENTS) {
    const rev = (await web(h, "GET", path)).rev;
    const command = stream
      ? { program: streamer(h, name), args: ["-p", "--output-format", "stream-json"] }
      : { program: adapter(h, name), args: [] };
    await web(h, "POST", path, {
      if_rev: rev,
      name,
      command,
      family,
      description: `A fake ${family} agent.`,
      enabled: true,
      models: [{ id: "fake-model", enabled: true }],
      fallback_model: "fake-model",
    });
    await ok(h, ["worker", "trust", "agent", name, "--yes"]);
  }
}

/** The catalog's limit of agent Runs at once, in all. */
export async function total(h: Harness, n: number): Promise<void> {
  const path = catalogPath(h);
  const rev = (await web(h, "GET", path)).rev;
  await web(h, "PATCH", path, { if_rev: rev, concurrency: { total: n } });
}

/** Everything of the module: the remote's address. `stream`: the catalog's agents are stream-json ones (see streamer). */
export async function setup(h: Harness, o: { stream?: boolean } = {}): Promise<string> {
  h.vars = { ...h.vars, ...ANY_OS };
  const build = agent(h.dir, "build", "printf 'worker acceptance\\n' > delivered.txt");
  const origin = await shopRepo(h, build, [["/usr/bin/true"]]);
  policy(h, build);
  const shape = agent(
    h.dir,
    "shape",
    `
test -r README.md || exit 21
! test -e .git || exit 22
printf '%s' '{"kind":"draft","spec":"Deliver one file.","assumptions":[],"tickets":[{"title":"Deliver file","criteria":["delivered.txt contains worker acceptance"],"profile":"web"}]}' > "$HMU_SHAPE_RESULT"`,
  );
  const review = agent(
    h.dir,
    "review",
    `
test "$(cat delivered.txt)" = 'worker acceptance' || exit 31
printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"`,
  );
  const chat = agent(h.dir, "chat", "printf 'local fixture reply\\n'");
  for (const [name, role, command] of [
    ["planner", "coordinator", shape],
    ["reviewer", "reviewer", review],
    ["lander", "queue", "/usr/bin/true"],
    ["host", "chat-host", chat],
  ] as const) {
    await ok(h, ["-p", "shop", "agent", "new", name, "--roles", role]);
    await ok(h, ["agent", "enroll", `shop/${name}`]);
    if (name === "planner" || name === "reviewer") policyFor(h, name, command);
  }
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
  const host = readJson(h, "agents/shop/host.json");
  write(h, "host/shop/host.json", {
    agent_id: host.agent_id,
    command: [chat],
    cwd: dirname(h.dir),
    env: ["PATH"],
    timeout_s: 10,
  });
  await ok(h, ["worker", "enroll", "--name", "acceptance-mac"]);
  for (const [role, name, family] of ROLES)
    await ok(h, [
      "worker",
      "import",
      "--role",
      role,
      "--from",
      `shop/${name}`,
      "--tool",
      "codex",
      "--model",
      "local",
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
  // The agents that run: the catalog's, which run the role scripts above;
  // the recipes only name the roles' seats.
  await catalog(h, o.stream === true);
  await ok(h, ["worker", "report"]);
  return origin;
}

/** The team of `project` on this machine: adopted from its agents, or made on the web. */
export async function team(
  h: Harness,
  project: string,
  origin: string,
  adopt: boolean,
): Promise<void> {
  if (adopt) {
    const argv = [
      "worker",
      "adopt",
      project,
      "--repo",
      "web",
      "--template",
      "web",
      "--group",
      "dev",
    ];
    for (const [role, name] of ROLES) argv.push("--adopt", `${role}=${name}`);
    await ok(h, argv);
    return;
  }
  const machine = readJson(h, "worker/machine.json");
  await web(h, "PUT", `/v1/projects/${project}/worker-team`, {
    worker_id: machine.worker_id,
    group: "dev",
    repo: {
      name: "web",
      url: origin,
      base: "main",
      author: { name: "Test Owner", email: "owner@example.org" },
    },
    template: "web",
    adopt: {},
  });
}

export const show = async (h: Harness, project: string, kind: string, code: string) =>
  JSON.parse(await ok(h, ["-p", project, "--json", kind, "show", code])) as Json;

export const step = async (h: Harness) => {
  await ok(h, ["worker", "run", "--once"]);
};

/** The real content-free wake endpoint with a machine proof, left at once. */
export async function events(h: Harness): Promise<void> {
  const machine = readJson(h, "worker/machine.json");
  const root = `${h.srv.url}/v1/workers/${machine.worker_id}`;
  const post = (path: string, body: unknown) =>
    fetch(`${root}${path}`, {
      method: "POST",
      headers: { "Hmu-Version": "1", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const c = await post("/challenge", {});
  expect(c.ok).toBe(true);
  const challenge = (await c.json()) as Json;
  expect(challenge.server_id).toBe(machine.server_id);
  const key = signingKeyOf(new Uint8Array(Buffer.from(String(machine.secret), "base64url")));
  const proof = signingString(
    String(machine.server_id),
    String(machine.worker_id),
    String(challenge.challenge),
    String(challenge.nonce),
  );
  const s = await post("/session", { challenge: challenge.challenge, signature: sign(key, proof) });
  expect(s.ok).toBe(true);
  const session = (await s.json()) as Json;
  const ctl = new AbortController();
  const r = await fetch(`${h.srv.url}/v1/worker/events`, {
    headers: { "Hmu-Version": "1", Authorization: `Bearer ${session.token}` },
    signal: ctl.signal,
  });
  expect(r.status).toBe(200);
  expect(String(r.headers.get("content-type")).startsWith("text/event-stream")).toBe(true);
  ctl.abort();
}
