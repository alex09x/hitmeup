/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A plan review has no build: the chooser avoids the planner's family, and an
// unknown planner family avoids none and says so in the worker's log.

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { chooseRun } from "../src/route-catalog.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";

const agent = (name: string, family: string, position: number): Agent => ({
  name,
  command: { program: name === "claude" ? "claude-agent-acp" : "codex-acp", args: [] },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position,
  models: [{ id: `${name}-small`, enabled: true, description: "", aliases: [], gone: false }],
  efforts: ["low", "medium", "high"],
  fallback_model: `${name}-small`,
});

function machine(agents: Agent[]) {
  const config = mkdtempSync(join(tmpdir(), "hmu-planrev-"));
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

const plan = {
  run: { purpose: "plan_review" },
  request: { title: "Add a thing", text: "Plan: add the thing" },
};
const by = (family: string | null) => ({ ...plan, planner: { family } });
const none = () => undefined;
const both = () => [agent("claude", "anthropic", 0), agent("codex", "openai", 1)];

describe("the choice of a plan review", () => {
  test("a plan from family A goes to family B, never to A", async () => {
    const { config, c } = machine(both());
    const a = await chooseRun(config, c, "review", by("Anthropic"), none, 1);
    expect(a.route?.tool).toBe("codex");
    a.release?.();
    const b = await chooseRun(config, c, "review", by("openai"), none, 1);
    expect(b.route?.tool).toBe("claude");
    b.release?.();
  });

  test("an unknown planner family picks an agent and logs it", async () => {
    const { config, c } = machine(both());
    const unknown = [by(null), by("  "), plan];
    for (const h of unknown) {
      const lines: string[] = [];
      const ch = await chooseRun(config, c, "review", h, none, 1, (l) => lines.push(l));
      expect(ch.route?.tool).toBe("claude");
      expect(lines.join("")).toContain("planner's family is unknown");
      ch.release?.();
    }
  });

  test("every agent of the planner's family refuses; a known family writes no notice", async () => {
    const solo = machine([agent("claude", "anthropic", 0)]);
    const lines: string[] = [];
    const refused = chooseRun(solo.config, solo.c, "review", by("anthropic"), none, 1, (l) =>
      lines.push(l),
    );
    expect(refused).rejects.toThrow("of a family other than anthropic");
    expect(lines).toEqual([]);
  });

  test("a code review with a blank build family still refuses", async () => {
    const { config, c } = machine(both());
    const review = { run: { purpose: "review" }, ticket: { title: "t", text: "x" }, candidate: {} };
    expect(chooseRun(config, c, "review", review, none, 1)).rejects.toThrow(
      "family of the build is missing",
    );
  });
});
