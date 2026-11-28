/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker run --once` against a local server and a real local
// repository: the machine signs in with its key, installs the role its
// grant gives, the role's Runner signs in with the machine's key by
// reference, the catalog's agent is chosen and run over ACP, its result is
// pushed and the end sent.

import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest, work } from "@hitmeup/proto";
import { type Env, run } from "../src/index.ts";
import { Git } from "../src/runner-git.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";
import { newMachine, saveMachine } from "../src/worker-state.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-worker-"));

async function origin(dir: string): Promise<string> {
  const g = new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });
  const plain = async (cwd: string, list: string[]) =>
    Git.said(await g.run(cwd, undefined, list), list);
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await plain(seed, ["add", "--all"]);
  await plain(seed, ["commit", "--quiet", "-m", "first"]);
  await plain(dir, ["clone", "--quiet", "--bare", "--", seed, join(dir, "origin.git")]);
  return join(dir, "origin.git");
}

/** A fake ACP agent: one session; its prompt writes index.html in the session's folder. */
const FAKE_ACP = (bun: string) => `#!${bun}
const fs = require("node:fs");
let buf = "", cwd = ".";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (b) => {
  buf += b;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentInfo: { version: "1.0" } } });
    if (m.method === "session/new") { cwd = m.params.cwd; send({ id: m.id, result: { sessionId: "S1", configOptions: [{ id: "model", category: "model", options: [{ value: "gpt-small" }] }] } }); }
    if (m.method === "session/set_config_option") send({ id: m.id, result: {} });
    if (m.method === "session/prompt") {
      fs.writeFileSync(cwd + "/index.html", "<h1>page</h1>\\n");
      fs.writeFileSync(process.env.HMU_RUN_REPORT, "made the page\\n");
      send({ method: "session/update", params: { sessionId: "S1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } } } });
      send({ id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;

describe("hmu worker run --once", () => {
  const state = { ends: [] as Record<string, unknown>[], reports: 0, claims: 0, sessions: 0 };
  let url = "";
  let agent: Agent;
  const grant = () => ({
    project: "shop",
    project_id: "P1",
    group: "team",
    repo: { name: "web", url, base: "main" },
    profile: {
      name: "web",
      repo: "web",
      rev: 1,
      sha256: work.profileDigest("web", 1, "web", [], 60),
      checks: [],
      timeout_s: 60,
    },
    roles: [
      {
        role: "build",
        recipe: "build",
        agent: "builder",
        agent_id: "A1",
        device_id: "D1",
        family: "openai",
        ready: true,
      },
    ],
  });
  const handoff = () => ({
    run: {
      id: "R1",
      purpose: "build",
      ref: "refs/heads/hmu/web-1/r1",
      fence: 2,
      lease_ms: 600_000,
      lease_remaining_ms: 600_000,
    },
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks: [], timeout_s: 60 },
    author: { name: "Test Owner", email: "owner@example.org" },
    ticket: { name: "web#1", title: "The page", text: "make a page" },
    request: { code: "web", title: "Site" },
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const p = new URL(req.url).pathname;
      const json = (v: unknown) => Response.json(v);
      if (p === "/v1/workers/W1/challenge")
        return json({ server_id: "S", challenge: "C", nonce: "N" });
      if (p === "/v1/workers/W1/session") return json({ token: "worker-token" });
      if (p === "/v1/worker/agents")
        return json({
          rev: 1,
          agents: [{ ...agent, approval: "approved", command_rev: 1 }],
          concurrency: { total: 2, per_agent: {} },
        });
      if (p === "/v1/worker/report") {
        state.reports += 1;
        return json({ ok: true });
      }
      if (p === "/v1/worker/grants") return json({ items: [grant()] });
      if (p === "/v1/worker/agent-checks/take") return json({ check: null });
      if (p === "/v1/worker/events")
        return new Response("", { headers: { "content-type": "text/event-stream" } });
      if (p === "/v1/agent-auth/challenge")
        return json({ challenge: "C2", expires_at: "2030-01-01T00:00:00Z" });
      if (p === "/v1/agent-auth/session") {
        state.sessions += 1;
        return json({
          token: "role-token",
          expires_at: "2030-01-01T00:00:00Z",
          session: { id: "S1", alias: "s1", generation: 0 },
        });
      }
      if (p === "/v1/projects/P1/runners")
        return json({ items: [{ agent_id: "A1", device_id: "D1" }] });
      if (p === "/v1/projects/P1/runs/claim") {
        state.claims += 1;
        return json(state.claims === 1 ? handoff() : { run: null });
      }
      if (p.endsWith("/renew") || p.endsWith("/activity")) return json({ ok: true });
      if (p.endsWith("/end")) {
        state.ends.push((await req.json()) as Record<string, unknown>);
        return json({ ticket_state: "Review" });
      }
      return Response.json({ error: { code: "not_found", message: `no ${p}` } }, { status: 404 });
    },
  });
  afterAll(() => server.stop(true));

  test("the granted builder runs the catalog's agent and its result goes to its own ref", async () => {
    const d = tmp();
    url = await origin(d);
    const config = join(d, "config");
    mkdirSync(config, { recursive: true, mode: 0o700 });
    const program = join(d, "fake-acp");
    writeFileSync(program, FAKE_ACP(process.execPath));
    chmodSync(program, 0o755);
    agent = {
      name: "codex",
      command: { program, args: [] },
      protocol: "acp",
      family: "openai",
      description: "a fake agent",
      enabled: true,
      position: 0,
      models: [{ id: "gpt-small", enabled: true, description: "", aliases: [] }],
      efforts: [],
      fallback_model: "gpt-small",
    };
    const m = newMachine(`http://127.0.0.1:${server.port}`, "box", null);
    m.server_id = "S";
    m.worker_id = "W1";
    saveMachine(config, m);
    const recipe = join(d, "builder.json");
    writeFileSync(recipe, JSON.stringify({ agent_id: "OLD", git_env: ["PATH", "HOME"] }));
    const p = Policy.parse({});
    p.recipes.build = { tool: "", model: "", family: "openai", source: recipe, address: "" };
    p.trust.folders.push(d);
    p.templates.web = { checks: [], timeout_s: 60 };
    p.trust.agents.codex = commandDigest(agent.command, agent.name);
    savePolicy(config, p);
    const out: string[] = [];
    const vars: Record<string, string> = { HMU_WORKER_ANY_OS: "1" };
    const env: Env = {
      configDir: config,
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      write: () => {},
      var: (k) => vars[k],
      openUrl: () => false,
      sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
      hostname: "box",
      prompt: () => undefined,
      now: () => Date.now(),
    };
    const code = await run(["worker", "run", "--once"], env);
    const said = out.join("");
    expect(said).toContain("running shop/builder as session S1: the machine's agent catalog");
    expect(said).toContain("run R1 of web#1: started with codex gpt-small");
    expect(said).toContain("run R1 of web#1: ended; the Ticket is in Review");
    expect(code).toBe(0);
    const [end] = state.ends;
    const result = end?.result as Record<string, unknown>;
    expect(end?.report).toBe("made the page");
    expect((end?.route as Record<string, unknown>).tool).toBe("codex");
    const g = new Git(["PATH", "HOME"]);
    const listed = await g.run(d, undefined, ["ls-remote", "--", url, "refs/heads/hmu/web-1/r1"]);
    expect(listed.out.split("\t")[0]).toBe(result.head_sha as string);
    // The role's policy file was installed without a command, and bound to the machine's key.
    const installed = JSON.parse(readFileSync(join(config, "worker", "installed.json"), "utf8"));
    expect(installed.length).toBe(1);
    const bindings = JSON.parse(readFileSync(join(config, "worker", "bindings.json"), "utf8"));
    expect(bindings).toEqual([
      { project: "shop", project_id: "P1", agent: "builder", agent_id: "A1", device_id: "D1" },
    ]);
    expect(existsSync(join(config, "agents"))).toBe(false);
    expect(state.reports).toBeGreaterThan(0);
  }, 60_000);
});
