/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The choice of a Run that was escalated after repeated failed reviews: the
// most capable model at the highest effort, another model than the failed one
// when there is one, and a refusal that says "no stronger agent" when none is.

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { RefusedError } from "../src/route.ts";
import { chooseRun } from "../src/route-catalog.ts";
import { escalationOf } from "../src/route-stronger.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { takeSeat } from "../src/worker-lanes-util.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";

const price = (out: number) => ({ input_usd: out / 5, output_usd: out });

const agent = (name: string, family: string, position: number, big: number): Agent => ({
  name,
  command: { program: name === "claude" ? "claude-agent-acp" : "codex-acp", args: [] },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position,
  models: [
    {
      id: `${name}-small`,
      enabled: true,
      description: "",
      aliases: [],
      gone: false,
      price: price(5),
    },
    {
      id: `${name}-big`,
      enabled: true,
      description: "",
      aliases: [],
      gone: false,
      price: price(big),
    },
  ],
  efforts: ["low", "medium", "high"],
  fallback_model: `${name}-small`,
});

function machine(agents: Agent[]) {
  const config = mkdtempSync(join(tmpdir(), "hmu-stronger-"));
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
  return { config, c };
}

const none = () => undefined;
const fix = (from: Record<string, string>) => ({
  run: { purpose: "fix" },
  ticket: { title: "Fix it", text: "the bug", criteria: [{ text: "it works" }] },
  escalation: { stronger: true, from, reviews: [{ run: "r1", verdict: "Not enough." }] },
});

test("the hand-off's escalation is read, and a plain fix asks for none", () => {
  expect(escalationOf(fix({ tool: "claude", model: "claude-big", effort: "high" }))).toEqual({
    tool: "claude",
    model: "claude-big",
    effort: "high",
  });
  expect(escalationOf({ run: { purpose: "fix" } })).toBeUndefined();
  expect(escalationOf({ escalation: { stronger: false } })).toBeUndefined();
});

test("an escalated build takes the most capable model at the highest effort, another model first", async () => {
  const { config, c } = machine([
    agent("claude", "anthropic", 0, 15),
    agent("codex", "openai", 1, 40),
  ]);
  const failed = { tool: "claude", model: "claude-small", effort: "medium" };
  const ch = await chooseRun(config, c, "build", fix(failed), none, Date.now());
  expect(ch.route).toMatchObject({ tool: "codex", model: "codex-big", effort: "high" });
  expect(ch.route?.source).toBe("default");
  ch.release?.();
});

test("when the failed build was the strongest model at a lower effort, the same model runs at the highest", async () => {
  const { config, c } = machine([agent("claude", "anthropic", 0, 15)]);
  const failed = { tool: "claude", model: "claude-big", effort: "medium" };
  const ch = await chooseRun(config, c, "build", fix(failed), none, Date.now());
  expect(ch.route).toMatchObject({ tool: "claude", model: "claude-big", effort: "high" });
  ch.release?.();
});

test("with no stronger agent the refusal says so and is marked for a person", async () => {
  const { config, c } = machine([agent("claude", "anthropic", 0, 15)]);
  const failed = { tool: "claude", model: "claude-big", effort: "high" };
  const err = await chooseRun(config, c, "build", fix(failed), none, Date.now()).catch((e) => e);
  expect(err).toBeInstanceOf(RefusedError);
  expect((err as RefusedError).refused.stronger).toBe(true);
  expect((err as RefusedError).refused.kept).toContain(
    "no agent of this machine's catalog is stronger",
  );
});

test("an equally priced other model is still an option; only the failed model at its top effort is not", async () => {
  const { config, c } = machine([
    agent("claude", "anthropic", 0, 15),
    agent("codex", "openai", 1, 15),
  ]);
  const failed = { tool: "claude", model: "claude-big", effort: "high" };
  const ch = await chooseRun(config, c, "build", fix(failed), none, Date.now());
  expect(ch.route).toMatchObject({ tool: "codex", model: "codex-big", effort: "high" });
  ch.release?.();
});

test("an unpriced model is not discarded as no stronger", async () => {
  const a = agent("codex", "openai", 1, 15);
  for (const m of a.models) delete m.price;
  const { config, c } = machine([agent("claude", "anthropic", 0, 15), a]);
  const failed = { tool: "claude", model: "claude-big", effort: "high" };
  const ch = await chooseRun(config, c, "build", fix(failed), none, Date.now());
  expect(ch.route?.tool).toBe("codex");
  ch.release?.();
});

test("a failed agent at its concurrency limit is still measured: no escalation to a cheaper free model", async () => {
  const { config, c } = machine([
    agent("claude", "anthropic", 0, 40),
    agent("codex", "openai", 1, 8),
  ]);
  c.catalog.concurrency.per_agent = { claude: 1 };
  // claude's only seat is taken by another Run: it is not among the free candidates.
  const seat = takeSeat(config, "claude", 1, 4);
  expect(seat).toBeDefined();
  const failed = { tool: "claude", model: "claude-big", effort: "high" };
  const err = await chooseRun(config, c, "build", fix(failed), none, Date.now()).catch((e) => e);
  expect(err).toBeInstanceOf(RefusedError);
  expect((err as RefusedError).refused.stronger).toBe(true);
  seat?.();
});

test("a failed model that is not in the catalog goes to a person, not to anything cheaper", async () => {
  const { config, c } = machine([
    agent("claude", "anthropic", 0, 15),
    agent("codex", "openai", 1, 40),
  ]);
  const failed = { tool: "gone", model: "gone-big", effort: "high" };
  const err = await chooseRun(config, c, "build", fix(failed), none, Date.now()).catch((e) => e);
  expect(err).toBeInstanceOf(RefusedError);
  expect((err as RefusedError).refused.stronger).toBe(true);
  expect((err as RefusedError).refused.kept).toContain("not in this machine's catalog");
});

test("a build that is not escalated, and a review, ignore the escalation", async () => {
  const { config, c } = machine([agent("claude", "anthropic", 0, 15)]);
  const plain = { run: { purpose: "build" }, ticket: { title: "t", text: "x", criteria: [] } };
  const ch = await chooseRun(config, c, "build", plain, none, Date.now());
  expect(ch.route?.model).toBe("claude-small");
  ch.release?.();
});

// An invented catalog of the real shape: claude-code / claude-sonnet-5-5 and codex / gpt-6.1-terra.
const real = (): Agent[] => [
  {
    ...agent("claude-code", "anthropic", 0, 15),
    models: [
      {
        id: "claude-sonnet-5-5",
        enabled: true,
        description: "",
        aliases: ["sonnet"],
        gone: false,
        price: price(15),
      },
    ],
    fallback_model: "claude-sonnet-5-5",
  },
  {
    ...agent("codex", "openai", 1, 40),
    models: [
      {
        id: "gpt-6.1-terra",
        enabled: true,
        description: "",
        aliases: ["terra"],
        gone: false,
        price: price(40),
      },
    ],
    fallback_model: "gpt-6.1-terra",
  },
];

test("a failed route of either real pair finds a stronger choice or the 'none stronger' refusal", async () => {
  const { config, c } = machine(real());
  const low = { tool: "claude-code", model: "claude-sonnet-5-5", effort: "high" };
  const ch = await chooseRun(config, c, "build", fix(low), none, Date.now());
  expect(ch.route).toMatchObject({ tool: "codex", model: "gpt-6.1-terra", effort: "high" });
  ch.release?.();
  const top = { tool: "codex", model: "gpt-6.1-terra", effort: "high" };
  const err = await chooseRun(config, c, "build", fix(top), none, Date.now()).catch((e) => e);
  expect((err as RefusedError).refused.kept).toContain("no agent of this machine's catalog");
  expect((err as RefusedError).refused.kept).not.toContain("not in this machine's catalog");
});

test("a failed route given by model alias, or with no tool and model at all, still gives a choice", async () => {
  const { config, c } = machine(real());
  const byAlias = { tool: "claude-code", model: "Sonnet", effort: "medium" };
  const a = await chooseRun(config, c, "build", fix(byAlias), none, Date.now());
  expect(a.route?.tool).toBe("codex");
  a.release?.();
  for (const from of [{}, { effort: "high" }]) {
    const ch = await chooseRun(config, c, "build", fix(from), none, Date.now());
    expect(ch.route).toMatchObject({ tool: "codex", model: "gpt-6.1-terra", effort: "high" });
    ch.release?.();
  }
  const nul = { ...fix({}), escalation: { stronger: true, from: null } };
  const bare = await chooseRun(config, c, "build", nul, none, Date.now());
  expect(bare.route?.tool).toBe("codex");
  bare.release?.();
});

test("a failed route naming an agent or model absent from the catalog still refuses, saying what was looked up", async () => {
  const { config, c } = machine(real());
  for (const from of [
    { tool: "gone", model: "claude-sonnet-5-5" },
    { tool: "claude-code", model: "gpt-9" },
    { model: "gpt-9" },
    { tool: "gone" },
  ]) {
    const err = await chooseRun(config, c, "build", fix(from), none, Date.now()).catch((e) => e);
    expect(err).toBeInstanceOf(RefusedError);
    expect((err as RefusedError).refused.kept).toContain("not in this machine's catalog");
    expect((err as RefusedError).refused.kept).toContain("looked up:");
  }
});
