/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A catalog model marked gone (also when an older server sends it as enabled)
// is never given to Jev and never chosen as a fallback or as a lead model.

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { chooseRun } from "../src/route-catalog.ts";
import { forgetNotOffered, rememberNotOffered } from "../src/route-gone.ts";
import { leadOrder, strongerOrder } from "../src/route-stronger.ts";
import { type Cached, eligible, saveCatalog } from "../src/worker-catalog.ts";
import { loadPolicy, Policy, savePolicy } from "../src/worker-policy.ts";
import { persist } from "../src/worker-state.ts";

const model = (id: string, gone: boolean, enabled = true) => ({
  id,
  enabled,
  description: "",
  aliases: [],
  gone,
});

const claude = (models: Agent["models"], fallback: string): Agent => ({
  name: "claude",
  command: { program: "claude-agent-acp", args: [] },
  protocol: "acp",
  family: "anthropic",
  description: "claude agent",
  enabled: true,
  position: 0,
  models,
  efforts: ["low", "medium", "high"],
  fallback_model: fallback,
});

function machine(agents: Agent[], extra: Record<string, unknown> = {}) {
  const config = mkdtempSync(join(tmpdir(), "hmu-route-gone-"));
  const c: Cached = {
    rev: 3,
    catalog: { agents, concurrency: { total: 4, per_agent: {} }, effort_descriptions: {} },
    awaiting: [],
    revs: {},
    unconnected: {},
  };
  saveCatalog(config, c);
  const p = Policy.parse({});
  for (const a of agents) p.trust.agents[a.name] = commandDigest(a.command, a.name);
  savePolicy(config, p);
  if (Object.keys(extra).length > 0) persist(config, "routing.json", JSON.stringify(extra));
  return { config, c };
}

test("a refreshed command can offer a model the old command refused", () => {
  const a = claude([model("sonnet", false)], "sonnet");
  const { config, c } = machine([a]);
  rememberNotOffered(a.name, "sonnet");
  const trust = loadPolicy(config).trust;
  expect(() => eligible(c, trust)).toThrow();
  a.command.args = ["--replacement"];
  trust.agents[a.name] = commandDigest(a.command, a.name);
  saveCatalog(config, c);
  expect(eligible(c, trust)).toHaveLength(1);
});

const ticket = {
  run: { purpose: "build" },
  ticket: { title: "Fix it", text: "the bug", criteria: [{ text: "it works" }] },
};
const key = (k: string) => (k === "TYPESAFE_API_KEY" ? "test-key" : undefined);

let asked: unknown;
const jev = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    asked = await req.json();
    return Response.json({
      answers: {
        model: {
          choice: "claude/claude-opus-4-1",
          confidence: 0.9,
          probabilities: { "claude/claude-opus-4-1": 0.9 },
        },
        effort: { score: 1 },
      },
    });
  },
});
afterAll(() => jev.stop(true));

test("c1/c2: a gone model, also sent as enabled, is not offered to Jev; the other version is", async () => {
  const a = claude(
    [model("claude-opus-5-5", true), model("claude-opus-4-1", false)],
    "claude-opus-4-1",
  );
  const { config, c } = machine([a], { jev: { endpoint: `http://127.0.0.1:${jev.port}/v1` } });
  const ch = await chooseRun(config, c, "build", ticket, key, Date.now());
  ch.release?.();
  const body = asked as { questions: { model: { criteria: Record<string, string> } } };
  expect(Object.keys(body.questions.model.criteria)).toEqual(["claude/claude-opus-4-1"]);
  expect(ch.route?.model).toBe("claude-opus-4-1");
});

test("c1: a gone fallback model is not the fallback, and a gone model is no lead or stronger choice", async () => {
  const a = claude(
    [model("claude-opus-5-5", true), model("claude-opus-4-1", false)],
    "claude-opus-5-5",
  );
  const { config, c } = machine([a]);
  const ch = await chooseRun(config, c, "build", ticket, () => undefined, Date.now());
  ch.release?.();
  expect(ch.route?.model).toBe("claude-opus-4-1");
  expect(leadOrder([a], [a], "").map(([, m]) => m)).toEqual(["claude-opus-4-1"]);
  expect(strongerOrder([a], {}, [a])?.map(([, m]) => m)).toEqual(["claude-opus-4-1"]);
  a.models[0] = { ...model("claude-opus-5-5", true), aliases: ["opus"] };
  a.models[1] = { ...model("claude-opus-4-1", false), aliases: ["opus"] };
  expect(leadOrder([a], [a], "opus")).toEqual([[0, "claude-opus-4-1"]]);
});

test("c1: an agent whose every model is gone, off or refused is not eligible", () => {
  const a = claude([model("claude-opus-5-5", true), model("claude-opus-4-1", false, false)], "x");
  const { c, config } = machine([a]);
  expect(() => eligible(c, loadTrust(config))).toThrow("no model switched on");
  forgetNotOffered();
  const b = claude([model("m", false)], "m");
  const m = machine([b]);
  expect(eligible(m.c, loadTrust(m.config))).toHaveLength(1);
  rememberNotOffered("claude", "m");
  expect(() => eligible(m.c, loadTrust(m.config))).toThrow("no model switched on");
  forgetNotOffered();
});

const loadTrust = (config: string) => loadPolicy(config).trust;
