/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The migration of a machine's old recipes, models file and routing file
// into its agent catalog, and its bringing to the server.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandDigest } from "@hitmeup/proto";
import { client } from "../src/io.ts";
import { loadCatalog } from "../src/worker-catalog.ts";
import { plan } from "../src/worker-migrate.ts";
import { migrate } from "../src/worker-migrate-send.ts";
import { loadPolicy, Policy, savePolicy } from "../src/worker-policy.ts";
import { persist } from "../src/worker-state.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-migrate-"));

function machine() {
  const d = tmp();
  const config = join(d, "config");
  mkdirSync(config, { mode: 0o700 });
  const bin = join(d, "bin");
  mkdirSync(bin);
  const adapter = join(bin, "claude-agent-acp");
  writeFileSync(adapter, "#!/bin/sh\n");
  chmodSync(adapter, 0o755);
  const build = join(d, "build.json");
  writeFileSync(build, JSON.stringify({ agent_id: "X", command: ["claude", "-p"] }));
  const review = join(d, "review.json");
  writeFileSync(review, JSON.stringify({ agent_id: "Y", command: ["codex", "exec"] }));
  const p = Policy.parse({});
  p.recipes.build = {
    tool: "claude",
    model: "sonnet",
    family: "anthropic",
    source: build,
    address: "",
  };
  p.recipes.review = {
    tool: "codex",
    model: "gpt-5",
    family: "openai",
    source: review,
    address: "",
  };
  savePolicy(config, p);
  const models = join(d, "models.json");
  writeFileSync(
    models,
    JSON.stringify({
      efforts: ["low", "medium"],
      effort_descriptions: { low: "little thought", medium: "some thought" },
      tools: {
        claude: {
          family: "anthropic",
          models: {
            sonnet: {
              id: "claude-sonnet-5",
              description: "the middle one",
              usd_per_million_tokens: { input: 3, output: 15 },
            },
          },
        },
      },
    }),
  );
  persist(
    config,
    "routing.json",
    JSON.stringify({ models, floor: { codex: 0.2 }, parallel: { max: 3, tools: { claude: 2 } } }),
  );
  const v = (k: string) => (k === "PATH" ? bin : undefined);
  return { config, v, adapter };
}

describe("the migration into the catalog", () => {
  test("each provider a recipe fixed becomes one ACP agent with the adapter found, models, prices and limits", () => {
    const { config, v, adapter } = machine();
    const p = plan(config, v);
    if (p === undefined) throw new Error("no plan");
    const [claude, codex] = p.catalog.agents;
    expect(claude).toMatchObject({
      name: "claude-code",
      command: { program: adapter, args: [] },
      protocol: "acp",
      family: "anthropic",
      fallback_model: "claude-sonnet-5",
      position: 0,
      efforts: ["low", "medium"],
    });
    expect(claude?.models).toEqual([
      {
        id: "claude-sonnet-5",
        enabled: true,
        description: "the middle one",
        price: { input_usd: 3, output_usd: 15 },
        aliases: ["sonnet"],
        gone: false,
      },
    ]);
    expect(codex).toMatchObject({
      name: "codex",
      command: { program: "codex-acp", args: [] },
      weekly_threshold: 0.2,
      fallback_model: "gpt-5",
      position: 1,
    });
    expect(p.missing).toEqual({ codex: "program_missing" });
    expect(p.catalog.concurrency).toEqual({ total: 3, per_agent: { "claude-code": 2 } });
    expect(p.catalog.effort_descriptions).toEqual({
      low: "little thought",
      medium: "some thought",
    });
  });

  describe("brought to the server", () => {
    const calls: string[] = [];
    let imported: { agents: { name: string; command: unknown }[] } | undefined;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const p = new URL(req.url).pathname;
        calls.push(p);
        if (p === "/v1/worker/agents/import") {
          imported = (await req.json()) as typeof imported;
          return Response.json({
            rev: 1,
            agents: imported?.agents.map((a) => ({ ...a, approval: "approved", command_rev: 1 })),
            concurrency: { total: 3, per_agent: {} },
          });
        }
        return Response.json({ ok: true });
      },
    });
    afterAll(() => server.stop(true));

    test("once per content: the commands taken are allowed here and a missing adapter is told", async () => {
      const { config, v } = machine();
      const c = client(`http://127.0.0.1:${server.port}`);
      expect(await migrate(c, config, v)).toBe(2);
      expect(calls).toEqual(["/v1/worker/agents/import", "/v1/worker/agents/codex/found"]);
      const trust = loadPolicy(config).trust;
      for (const a of imported?.agents ?? [])
        expect(trust.agents[a.name]).toBe(commandDigest(a.command as never, a.name));
      expect(trust.unreported).toEqual({});
      expect(loadCatalog(config)?.unconnected).toEqual({ codex: "program_missing" });
      expect(await migrate(c, config, v)).toBeUndefined();
      expect(calls.length).toBe(2);
    });
  });
});
