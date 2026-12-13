/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The pace of the weekly limits corrects Jev's order of models; the floor and
// the family of a review stay hard rules; each chosen Run is journaled.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { chooseRun } from "../src/route-catalog.ts";
import { corrections } from "../src/route-pace-choice.ts";
import { save as saveWeek } from "../src/route-quota.ts";
import { share } from "../src/route-runs.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";
import { persist } from "../src/worker-state.ts";

const HOUR = 3600 * 1000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const secs = (ms: number) => Math.floor(ms / 1000);

const agent = (
  name: string,
  family: string,
  position: number,
  more: Partial<Agent> = {},
): Agent => ({
  name,
  command: { program: name === "claude" ? "claude-agent-acp" : "codex-acp", args: [] },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position,
  models: [
    { id: `${name}-small`, enabled: true, description: "", aliases: [], gone: false },
    { id: `${name}-big`, enabled: true, description: "", aliases: [], gone: false },
  ],
  efforts: ["low", "medium", "high"],
  fallback_model: `${name}-small`,
  ...more,
});

function machine(agents: Agent[], extra: Record<string, unknown> = {}) {
  const config = mkdtempSync(join(tmpdir(), "hmu-pace-choice-"));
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

/** Two readings of a week: `before` hours ago and now, `reset` hours from now. */
function week(
  config: string,
  tool: string,
  was: number,
  left: number,
  before: number,
  reset: number,
) {
  const resets_at = secs(NOW + reset * HOUR);
  saveWeek(config, tool, { weekly_left: was, resets_at, at: NOW - before * HOUR });
  saveWeek(config, tool, { weekly_left: left, resets_at, at: NOW });
}

const ticket = {
  run: { purpose: "build" },
  ticket: { title: "Fix it", text: "the bug", criteria: [{ text: "it works" }] },
};
const key = (k: string) => (k === "TYPESAFE_API_KEY" ? "test-key" : undefined);

let answer: Record<string, number> = {};
let named = "codex/codex-small";
const jev = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch() {
    return Response.json({
      answers: {
        model: { choice: named, confidence: 0.5, probabilities: answer },
        effort: { score: 1 },
      },
    });
  },
});
afterAll(() => jev.stop(true));

const two = () =>
  machine([agent("claude", "anthropic", 0), agent("codex", "openai", 1)], {
    jev: { endpoint: `http://127.0.0.1:${jev.port}/v1` },
  });

describe("the pace corrects Jev's order", () => {
  test("c1: equal suitability: the week that resets soon is spent first", async () => {
    answer = { "claude/claude-small": 0.5, "codex/codex-small": 0.5 };
    named = "codex/codex-small";
    const { config, c } = two();
    week(config, "claude", 0.21, 0.2, 2, 5);
    week(config, "codex", 0.81, 0.8, 2, 6 * 24);
    const ch = await chooseRun(config, c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("claude");
    // Jev's own values stay; the note says the order changed.
    expect(ch.route?.confidence).toBe(0.5);
    expect(ch.route?.second).toEqual({ model: "claude-small", probability: 0.5 });
    expect(ch.route?.why).toContain("the pace of the weekly limits put claude/claude-small ahead");
    ch.release?.();
  });

  test("c2: equal suitability: the week that runs out before its reset is spared", async () => {
    answer = { "claude/claude-small": 0.5, "codex/codex-small": 0.5 };
    named = "claude/claude-small";
    const { config, c } = two();
    week(config, "claude", 0.5, 0.44, 3, 72);
    week(config, "codex", 0.6, 0.6, 3, 72);
    const ch = await chooseRun(config, c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("codex");
    ch.release?.();
  });

  test("c3: a clearly higher Jev probability still wins", async () => {
    answer = { "claude/claude-small": 0.95, "codex/codex-small": 0.05 };
    named = "claude/claude-small";
    const { config, c } = two();
    week(config, "claude", 0.5, 0.44, 3, 72);
    week(config, "codex", 0.6, 0.6, 3, 72);
    const ch = await chooseRun(config, c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("claude");
    expect(ch.route?.why).toBeUndefined();
    ch.release?.();
  });

  test("c5: an agent under its floor is never chosen, whatever the correction says", async () => {
    answer = { "claude/claude-small": 0.5, "codex/codex-small": 0.5 };
    named = "claude/claude-small";
    const { config, c } = machine(
      [agent("claude", "anthropic", 0, { weekly_threshold: 0.3 }), agent("codex", "openai", 1)],
      { jev: { endpoint: `http://127.0.0.1:${jev.port}/v1` } },
    );
    // Claude: little left, resetting soon (a big bonus), but under its floor.
    week(config, "claude", 0.21, 0.2, 2, 5);
    week(config, "codex", 0.81, 0.8, 2, 6 * 24);
    const ch = await chooseRun(config, c, "build", ticket, key, NOW);
    expect(ch.route?.tool).toBe("codex");
    ch.release?.();
  });

  test("c3: a provider without a pace gets an even-pace correction, not a bonus; none have a pace: 0", () => {
    const agents = [agent("claude", "anthropic", 0), agent("codex", "openai", 1)];
    const { config } = machine(agents);
    // Claude: a real pace, heading for empty. Codex: one reading, 0.2 left, 72 h to the reset.
    week(config, "claude", 0.5, 0.44, 3, 72);
    const resets_at = secs(NOW + 72 * HOUR);
    saveWeek(config, "codex", { weekly_left: 0.2, resets_at, at: NOW });
    const [a, b] = corrections(config, agents, NOW);
    expect(a).toBeLessThan(0);
    // even pace: 0.2 left against 72/168 of the week ahead: behind, so a penalty
    expect(b).toBeLessThan(0);
    const spare = machine(agents);
    saveWeek(spare.config, "codex", { weekly_left: 0.9, resets_at, at: NOW });
    week(spare.config, "claude", 0.5, 0.44, 3, 72);
    expect((corrections(spare.config, agents, NOW)[1] ?? 0) > 0).toBe(true);
    // nobody has a pace: all 0, whatever is stored
    const none = machine(agents);
    saveWeek(none.config, "claude", { weekly_left: 0.1, resets_at, at: NOW });
    saveWeek(none.config, "codex", { weekly_left: 0.9, resets_at, at: NOW });
    expect(corrections(none.config, agents, NOW)).toEqual([0, 0]);
  });

  test("without Jev the fallback models are ordered by the correction", async () => {
    const { config, c } = machine([agent("claude", "anthropic", 0), agent("codex", "openai", 1)]);
    week(config, "claude", 0.5, 0.44, 3, 72);
    week(config, "codex", 0.6, 0.6, 3, 72);
    const ch = await chooseRun(config, c, "build", ticket, () => undefined, NOW);
    expect(ch.route).toMatchObject({ tool: "codex", model: "codex-small", source: "default" });
    expect(ch.route?.why).toContain("Jev did not answer");
    expect(ch.route?.why).toContain("the pace of the weekly limits put codex/codex-small ahead");
    ch.release?.();
  });
});

describe("a review", () => {
  const review = (family: string) => ({
    ...ticket,
    run: { purpose: "review" },
    candidate: { family },
  });

  test("the review threshold reserves Claude for reviews while its week and pace favor Codex for builds", async () => {
    const { config, c } = machine([
      agent("claude", "anthropic", 0, { weekly_threshold: 0.3, review_weekly_threshold: 0.1 }),
      agent("codex", "openai", 1),
    ]);
    week(config, "claude", 0.55, 0.2, 3, 72);
    week(config, "codex", 0.7, 0.7, 3, 72);
    const build = await chooseRun(config, c, "build", ticket, () => undefined, NOW);
    expect(build.route?.tool).toBe("codex");
    build.release?.();
    const chosen = await chooseRun(
      config,
      c,
      "review",
      {
        ...review("openai"),
        review_ready_at: NOW,
      },
      () => undefined,
      NOW,
    );
    expect(chosen.route?.tool).toBe("claude");
    chosen.release?.();
    delete c.catalog.agents[0]?.review_weekly_threshold;
    await expect(
      chooseRun(
        config,
        c,
        "review",
        {
          ...review("openai"),
          review_ready_at: NOW,
        },
        () => undefined,
        NOW,
      ),
    ).rejects.toThrow("30 % review threshold");
  });

  test("ticket and plan reviews wait for another family, then use a different enabled model", async () => {
    const { config, c } = machine(
      [
        agent("claude", "anthropic", 0, { review_weekly_threshold: 0.25 }),
        agent("codex", "openai", 1),
        agent("disabled", "google", 2, { enabled: false }),
      ],
      { review_fallback_seconds: 10 },
    );
    week(config, "claude", 0.2, 0.2, 3, 72);
    const origin = { family: "OpenAI", model: "codex-small" };
    for (const h of [
      { ...review("OpenAI"), candidate: origin, review_ready_at: NOW },
      { run: { purpose: "plan_review" }, planner: origin, review_ready_at: NOW },
    ]) {
      await expect(chooseRun(config, c, "review", h, () => undefined, NOW + 9999)).rejects.toThrow(
        "anthropic): under the 25 % review threshold",
      );
      const chosen = await chooseRun(config, c, "review", h, () => undefined, NOW + 10000);
      expect(chosen.route).toMatchObject({ model: "codex-big", same_family_review: true });
      chosen.release?.();
    }
    const codex = c.catalog.agents.find((a) => a.name === "codex");
    const large = codex?.models.find((m) => m.id === "codex-big");
    if (large === undefined) throw new Error("missing fixture model");
    large.enabled = false;
    await expect(
      chooseRun(
        config,
        c,
        "review",
        {
          ...review("OpenAI"),
          candidate: origin,
          review_ready_at: NOW,
        },
        () => undefined,
        NOW + 10000,
      ),
    ).rejects.toThrow("enable an eligible agent");
  });

  test("c4: a build by Codex is reviewed by Claude; a roles.review model does not override it", async () => {
    const { config, c } = machine([agent("claude", "anthropic", 0), agent("codex", "openai", 1)], {
      roles: { review: { models: ["codex-big"] } },
    });
    const ch = await chooseRun(config, c, "review", review("openai"), () => undefined, NOW);
    expect(ch.route?.tool).toBe("claude");
    ch.release?.();
  });

  test("a roles.review model is a soft preference among the allowed agents", async () => {
    const agents = [
      agent("claude", "anthropic", 0),
      agent("codex", "openai", 1),
      agent("gem", "google", 2),
    ];
    const plain = machine(agents);
    const a = await chooseRun(
      plain.config,
      plain.c,
      "review",
      review("openai"),
      () => undefined,
      NOW,
    );
    expect(a.route?.tool).toBe("claude");
    a.release?.();
    const liked = machine(agents, { roles: { review: { models: ["gem-small"] } } });
    const b = await chooseRun(
      liked.config,
      liked.c,
      "review",
      review("openai"),
      () => undefined,
      NOW,
    );
    expect(b.route?.tool).toBe("gem");
    expect(b.route?.why).toContain("the review model preference put gem/gem-small ahead");
    expect(b.route?.why).not.toContain("the pace of the weekly limits");
    b.release?.();
  });
});

describe("the run journal", () => {
  test("c6: each chosen Run is appended with its provider and role", async () => {
    const { config, c } = machine([agent("claude", "anthropic", 0), agent("codex", "openai", 1)]);
    const a = await chooseRun(config, c, "build", ticket, () => undefined, NOW);
    a.release?.();
    const b = await chooseRun(
      config,
      c,
      "review",
      { ...ticket, run: { purpose: "review" }, candidate: { family: "anthropic" } },
      () => undefined,
      NOW + 1,
    );
    b.release?.();
    // Routing adds elapsed decision time to the injected clock before journaling.
    const s = share(config, NOW + HOUR);
    expect(s.all).toEqual({ claude: 0.5, codex: 0.5 });
    expect(s.build_fix).toEqual({ claude: 1 });
  });
});
