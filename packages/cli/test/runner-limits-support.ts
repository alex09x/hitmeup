/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Support for the tests of the weekly limits a Run stores under the key of the
// catalog agent that ran: a Job on this machine with a fake program, a machine
// with a one-agent catalog.

import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { limitKey } from "../src/limit-key.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Job } from "../src/runner-job.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";

export const tmp = () => mkdtempSync(join(tmpdir(), "hmu-limits-"));
const never = new Promise<string>(() => {});

/** The week a Claude program reports: the seven-day window, `used` of it spent. */
export const rateInfo = (used: number) => ({
  rateLimitType: "seven_day",
  utilization: used,
  resetsAt: Math.floor(Date.now() / 1000) + 3600,
});

/** An executable `name` in a new folder with `body` as its script; its path. */
export function program(name: string, body: string): string {
  const path = join(tmp(), name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A program named claude that streams one weekly event as Claude's stream-json does. */
export function streamer(used: number): string {
  const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: rateInfo(used) });
  return program("claude", `cat > /dev/null\necho '${line}'\necho '{"type":"result"}'`);
}

const ACP = (used: number) => `
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (b) => {
  buf += b;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") send({ id: m.id, result: { sessionId: "S1" } });
    if (m.method === "session/prompt") {
      const info = ${JSON.stringify(rateInfo(used))};
      send({ method: "session/update", params: { sessionId: "S1", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" },
        _meta: { "_claude/rateLimit": info } } } });
      setTimeout(() => send({ id: m.id, result: { stopReason: "end_turn" } }), 20);
    }
  }
});
`;

/** An ACP adapter named `name` (a wrapper around a script) that reports a Claude week. */
export function adapter(name: string, used: number): string {
  const script = join(tmp(), "agent.js");
  writeFileSync(script, ACP(used));
  return program(name, `exec "${process.execPath}" "${script}"`);
}

/** A catalog agent named `name` of `family` that starts `command`, with a floor of 20 %. */
export const catalogAgent = (name: string, family: string, command: string[]): Agent => ({
  name,
  command: { program: command[0] as string, args: command.slice(1) },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position: 0,
  weekly_threshold: 0.2,
  models: [{ id: `${name}-small`, enabled: true, description: "", aliases: [], gone: false }],
  efforts: ["medium"],
  fallback_model: `${name}-small`,
});

/** A machine whose catalog is `a` alone, approved as it is. */
export function machineOf(a: Agent) {
  const config = tmp();
  const c: Cached = {
    rev: 1,
    catalog: { agents: [a], concurrency: { total: 4, per_agent: {} }, effort_descriptions: {} },
    awaiting: [],
    revs: {},
    unconnected: {},
  };
  saveCatalog(config, c);
  const p = Policy.parse({});
  p.trust.agents[a.name] = commandDigest(a.command, a.name);
  savePolicy(config, p);
  return { config, c, p };
}

/** Run `argv` as the managed Run of a role whose recipe says `protocol`, the limits kept in `config`. */
export async function runManaged(
  config: string,
  a: Agent,
  argv: string[],
  protocol: "plain" | "acp",
): Promise<void> {
  const d = tmp();
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({ agent_id: "A", command: ["unused"], protocol, git_env: ["PATH", "HOME"] }),
    "A",
    true,
  );
  const job = new Job({
    cfg,
    state: join(d, "state"),
    addr: "shop/builder",
    handoff: { run: { id: "R1" }, repo: { name: "web" } },
    argv,
    limits: config,
    limit: limitKey(a),
    managed: true,
    catalog: true,
    cancel: never,
  });
  const done = await job.agent(argv, await job.fresh("tree"), "do it", 20_000, []);
  if (!done.ok()) throw new Error(`the agent failed: ${done.err}`);
}
