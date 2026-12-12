/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agents of the routing file's `api` section brought into the catalog.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client } from "../src/io.ts";
import { plan } from "../src/worker-migrate.ts";
import { migrate } from "../src/worker-migrate-send.ts";
import { persist } from "../src/worker-state.ts";

const API = {
  agents: [
    {
      name: "fix-a",
      tool: "claude-code",
      family: "anthropic",
      keychain: "hitmeup-test-a",
      budget_usd: 150,
      expires_at: 2_000_000_000,
      parallel: 2,
      models: [{ id: "model-x", price: { input_usd: 3, output_usd: 15 } }, { id: "model-y" }],
    },
    {
      name: "fix-b",
      tool: "claude-code",
      family: "anthropic",
      keychain: "hitmeup-test-b",
      parallel: 1,
      models: [{ id: "model-x" }],
    },
    {
      name: "fix-c",
      tool: "codex",
      family: "openai",
      keychain: "hitmeup-test-c",
      parallel: 3,
      models: [{ id: "model-z", price: { input_usd: 1, output_usd: 4 } }],
    },
  ],
};

function machine(api: unknown) {
  const d = mkdtempSync(join(tmpdir(), "hmu-migrate-api-"));
  const config = join(d, "config");
  mkdirSync(config, { mode: 0o700 });
  const bin = join(d, "bin");
  mkdirSync(bin);
  const adapter = join(bin, "claude-agent-acp");
  writeFileSync(adapter, "#!/bin/sh\n");
  chmodSync(adapter, 0o755);
  persist(
    config,
    "routing.json",
    JSON.stringify({ parallel: { max: 6, tools: {} }, ...(api ? { api } : {}) }),
  );
  const v = (k: string) => (k === "PATH" ? bin : undefined);
  return { config, v, adapter };
}

describe("api agents from the machine's settings", () => {
  test("each entry is an ACP agent with the key setting, family, models, prices and its own limit", () => {
    const { config, v, adapter } = machine(API);
    const p = plan(config, v);
    if (p === undefined) throw new Error("no plan");
    const [a, b, c] = p.catalog.agents;
    expect(a).toMatchObject({
      name: "fix-a",
      command: { program: adapter, args: [] },
      protocol: "acp",
      family: "anthropic",
      enabled: true,
      api_key: { keychain: "hitmeup-test-a", budget_usd: 150, expires_at: 2_000_000_000 },
    });
    expect(a?.models.map((m) => [m.id, m.enabled, m.price])).toEqual([
      ["model-x", true, { input_usd: 3, output_usd: 15 }],
      ["model-y", true, undefined],
    ]);
    expect(b?.api_key).toEqual({ keychain: "hitmeup-test-b", budget_usd: 200 });
    expect(c).toMatchObject({ name: "fix-c", family: "openai", command: { program: "codex-acp" } });
    expect(p.catalog.concurrency.per_agent).toEqual({ "fix-a": 2, "fix-b": 1, "fix-c": 3 });
    // The adapter of Codex is not found: that agent only.
    expect(p.missing).toEqual({ "fix-c": "program_missing" });
  });

  test("c4: an imported agent carries no value but the Keychain service name", () => {
    const { config, v } = machine(API);
    const p = plan(config, v);
    const text = JSON.stringify(p?.catalog);
    expect(text).not.toMatch(/sk-|secret|password/i);
    for (const a of p?.catalog.agents ?? [])
      expect(Object.keys(a.api_key ?? {}).sort()).not.toContain("key");
  });

  test("without the section nothing is planned", () => {
    const { config, v } = machine(undefined);
    expect(plan(config, v)).toBeUndefined();
  });

  describe("brought to the server", () => {
    const calls: string[] = [];
    const held = new Map<string, Record<string, unknown>>();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const p = new URL(req.url).pathname;
        calls.push(p);
        if (p === "/v1/worker/agents/import") {
          const body = (await req.json()) as { agents: { name: string }[] };
          // Once per name: an agent the catalog holds stays as the owner left it.
          for (const a of body.agents) if (!held.has(a.name)) held.set(a.name, a);
          return Response.json({
            rev: 1,
            agents: [...held.values()].map((a) => ({ ...a, approval: "approved", command_rev: 1 })),
            concurrency: { total: 6, per_agent: {} },
          });
        }
        return Response.json({ ok: true });
      },
    });
    afterAll(() => server.stop(true));

    test("once, the missing adapter told for its agent only, an owner's edit stands", async () => {
      const { config, v } = machine(API);
      const c = client(`http://127.0.0.1:${server.port}`);
      expect(await migrate(c, config, v)).toBe(3);
      expect(calls).toEqual(["/v1/worker/agents/import", "/v1/worker/agents/fix-c/found"]);
      held.set("fix-a", { ...(held.get("fix-a") as object), enabled: false });
      expect(await migrate(c, config, v)).toBeUndefined();
      expect(calls.length).toBe(2);
      expect(held.get("fix-a")?.enabled).toBe(false);
    });
  });
});
