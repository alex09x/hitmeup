/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A role whose every agent is under its weekly limit waits before any claim:
// repeated cycles say it once, a new week, limit, threshold or team ends it,
// and a restarted worker keeps what it said.

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { save } from "../src/route-quota.ts";
import { claimHeld, limitWait, reviewHeld } from "../src/route-wait.ts";
import type { Cached } from "../src/worker-catalog.ts";
import { limitWaits } from "../src/worker-limit-wait.ts";
import { Policy, type Trust } from "../src/worker-policy.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-limit-wait-"));
const NOW = 1_800_000_000_000;
const RESET = NOW / 1000 + 3600;

const PROGRAMS: Record<string, string> = { claude: "claude-agent-acp", codex: "codex-acp" };

const agent = (name: string, family: string, threshold = 0.1): Agent => ({
  name,
  command: { program: PROGRAMS[name.split("-")[0] ?? ""] ?? "custom-acp", args: [] },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position: 0,
  models: [{ id: "m", enabled: true, description: "", aliases: [], gone: false }],
  efforts: ["low", "medium", "high"],
  fallback_model: "m",
  weekly_threshold: threshold,
});

const cached = (agents: Agent[]): Cached => ({
  rev: 1,
  catalog: { agents, concurrency: { total: 4, per_agent: {} }, effort_descriptions: {} },
  awaiting: [],
  revs: {},
  unconnected: {},
});

function trust(agents: Agent[]): Trust {
  const p = Policy.parse({});
  for (const a of agents) p.trust.agents[a.name] = commandDigest(a.command, a.name);
  return p.trust;
}

const week = (d: string, tool: string, left: number, resets: number | null = RESET) =>
  save(d, tool, { weekly_left: left, resets_at: resets, at: NOW });

test("every agent under its threshold waits; one above does not (also across roles)", () => {
  const d = tmp();
  const a = [agent("claude", "anthropic"), agent("codex", "openai")];
  const [c, t] = [cached(a), trust(a)];
  week(d, "claude", 0.05);
  expect(limitWait(d, c, t, "build", NOW)).toBeUndefined();
  week(d, "codex", 0.02);
  const w = limitWait(d, c, t, "build", NOW);
  expect(w?.agents.map((x) => x.agent)).toEqual(["claude", "codex"]);
  expect(w?.resets_at).toBe(RESET);
  expect(limitWait(d, c, t, "shape", NOW)).toBeDefined();
  expect(limitWait(d, c, t, "queue", NOW)).toBeUndefined();
  expect(limitWait(d, c, t, "chat", NOW)).toBeUndefined();
});

test("a review waits only when each builder family's reviewers are under; another family above takes it", () => {
  const d = tmp();
  const a = [agent("claude", "anthropic"), agent("codex", "openai")];
  const [c, t] = [cached(a), trust(a)];
  week(d, "codex", 0.02);
  // Anthropic builds go to codex (held), openai builds go to claude (free): no wait.
  expect(limitWait(d, c, t, "review", NOW)).toBeUndefined();
  week(d, "claude", 0.02);
  expect(limitWait(d, c, t, "review", NOW)?.agents).toHaveLength(2);
  // A third family with a free agent is a reviewer of either build.
  const b = [...a, agent("other", "third")];
  expect(limitWait(d, cached(b), trust(b), "review", NOW)).toBeUndefined();
});

test("a refusal that is not a week is not a wait: one family, a full place", () => {
  const d = tmp();
  const solo = [agent("codex", "openai")];
  week(d, "codex", 0.02);
  // Every agent held: a review of any build waits too (a build of another family could go to it).
  expect(limitWait(d, cached(solo), trust(solo), "review", NOW)).toBeDefined();
  // But the family of the lone agent has no reviewer to wait for: not a limit wait.
  expect(reviewHeld(d, cached(solo), trust(solo), NOW).size).toBe(0);
  expect(limitWait(d, cached(solo), trust(solo), "build", NOW)).toBeDefined();
  // No catalog agent may take it: nothing to wait for.
  expect(limitWait(d, cached([]), trust([]), "build", NOW)).toBeUndefined();
});

test("the claim's held map carries * when the review role as a whole waits", () => {
  const d = tmp();
  const a = [agent("claude", "anthropic"), agent("codex", "openai")];
  const [c, t] = [cached(a), trust(a)];
  week(d, "codex", 0.02);
  // Only codex held: anthropic builds wait (their reviewer is codex); no role-wide wait.
  expect(Object.keys(claimHeld(d, c, t, NOW))).toEqual(["anthropic"]);
  week(d, "claude", 0.02);
  const m = claimHeld(d, c, t, NOW);
  expect(Object.keys(m).sort()).toEqual(["*", "anthropic", "openai"]);
  expect(m["*"]).toContain("claude");
  expect(m["*"]).toContain("codex");
  // A single agent held: no family entry, but the role waits, whatever built the Ticket.
  const solo = [agent("codex", "openai")];
  expect(Object.keys(claimHeld(d, cached(solo), trust(solo), NOW))).toEqual(["*"]);
  // A week that rose: nothing is held.
  week(d, "claude", 1);
  week(d, "codex", 1);
  expect(claimHeld(d, c, t, NOW)).toEqual({});
});

test("an unknown reset is shown as unknown; a reset ends the wait", () => {
  const d = tmp();
  const a = [agent("codex", "openai")];
  const [c, t] = [cached(a), trust(a)];
  week(d, "codex", 0.02, null);
  const lines: string[] = [];
  limitWaits(d, c, t, ["build"], NOW, (l) => lines.push(l), "UTC");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("reset time unknown");
  expect(lines[0]).toContain("codex (codex: 2 % left, under 10 %)");
  // A week that has reset is unknown again: the role is free.
  week(d, "codex", 0.02, RESET);
  expect(limitWait(d, c, t, "build", RESET * 1000 + 1)).toBeUndefined();
});

test("one line enters the wait, none while it lasts, one when it ends", () => {
  const d = tmp();
  const a = [agent("codex", "openai")];
  const [c, t] = [cached(a), trust(a)];
  week(d, "codex", 0.02);
  const lines: string[] = [];
  const cycle = (left?: number) => {
    if (left !== undefined) week(d, "codex", left);
    return limitWaits(d, c, t, ["build", "build", "queue"], NOW + 1, (l) => lines.push(l), "UTC");
  };
  for (let i = 0; i < 4; i++) expect(cycle().has("build")).toBe(true);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith("waiting for a weekly limit (build): codex");
  // The figure moving under the threshold is no new entry.
  cycle(0.03);
  expect(lines).toHaveLength(1);
  // Raising the limit over the threshold ends it, once.
  expect(cycle(0.5).has("build")).toBe(false);
  cycle();
  expect(lines).toHaveLength(2);
  expect(lines[1]).toStartWith("weekly limit wait ended (build)");
});

test("a changed threshold or team ends the wait; a restart does not say it again", () => {
  const d = tmp();
  const a = [agent("codex", "openai")];
  week(d, "codex", 0.05);
  const lines: string[] = [];
  const run = (agents: Agent[]) =>
    limitWaits(d, cached(agents), trust(agents), ["build"], NOW, (l) => lines.push(l), "UTC");
  expect(run(a).has("build")).toBe(true);
  // The worker restarts: the same wait, said before, is not said again.
  expect(run(a).has("build")).toBe(true);
  expect(lines).toHaveLength(1);
  // Threshold lowered under what is left: the role may take work.
  expect(run([agent("codex", "openai", 0.01)]).has("build")).toBe(false);
  expect(lines).toHaveLength(2);
  // Back over it: a new wait. A second agent above its threshold (team change) ends it.
  expect(run(a).has("build")).toBe(true);
  expect(run([...a, agent("claude", "anthropic")]).has("build")).toBe(false);
  expect(lines.map((l) => l.split(" ")[0])).toEqual(["waiting", "weekly", "waiting", "weekly"]);
});

test("a full reviewer, or a same-family agent above its threshold, does not keep a Ticket from waiting", () => {
  const d = tmp();
  // codex builds go to claude and zed-b only. zed-b has no free place (cap 0).
  const a = [agent("claude", "anthropic"), agent("zed-b", "anthropic"), agent("codex", "openai")];
  const c = cached(a);
  c.catalog.concurrency = { total: 4, per_agent: { "zed-b": 0 } };
  const t = trust(a);
  week(d, "claude", 0.04);
  week(d, "zed-b", 0.04);
  // codex is above its threshold (no week stored); it cannot review its own build.
  expect([...reviewHeld(d, c, t, NOW).keys()]).toEqual(["openai"]);
  // The full reviewer is above its threshold but busy: the wait holds, only claude is listed.
  week(d, "zed-b", 0.9);
  const w = reviewHeld(d, c, t, NOW).get("openai");
  expect(w?.agents.map((x) => x.agent)).toEqual(["claude"]);
  // It gets a free place: it may take the review, no wait.
  c.catalog.concurrency = { total: 4, per_agent: {} };
  expect(reviewHeld(d, c, t, NOW).size).toBe(0);
  // Nobody under its week (the busy one above): not a limit wait.
  c.catalog.concurrency = { total: 4, per_agent: { "zed-b": 0 } };
  week(d, "claude", 0.9);
  expect(reviewHeld(d, c, t, NOW).size).toBe(0);
  expect(limitWait(d, c, t, "review", NOW)).toBeUndefined();
});

test("a review held for one builder family is decided per family, with one entry each way", () => {
  const d = tmp();
  // Two anthropic agents and one openai agent: openai builds go to the anthropic pair.
  const a = [
    agent("claude", "anthropic"),
    agent("claude-b", "anthropic"),
    agent("codex", "openai"),
  ];
  const [c, t] = [cached(a), trust(a)];
  week(d, "claude", 0.02);
  week(d, "claude-b", 0.02);
  const lines: string[] = [];
  const cycle = () => limitWaits(d, c, t, ["review"], NOW, (l) => lines.push(l), "UTC");
  // Anthropic builds can go to codex (free); openai builds wait. The role does not wait.
  for (let i = 0; i < 3; i++) {
    const w = cycle();
    expect(w.has("review")).toBe(false);
    expect([...w.keys()]).toEqual(["review:openai"]);
  }
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("review:openai");
  expect([...reviewHeld(d, c, t, NOW).keys()]).toEqual(["openai"]);
  // The limit rises over the threshold: the family is released, once.
  week(d, "claude", 0.5);
  expect(cycle().size).toBe(0);
  cycle();
  expect(lines).toHaveLength(2);
  expect(lines[1]).toStartWith("weekly limit wait ended (review:openai)");
  // Everyone under: the role itself waits, the families are not listed again.
  week(d, "claude", 0.02);
  week(d, "codex", 0.02);
  expect([...cycle().keys()]).toEqual(["review"]);
});

test("a wait that moves between a builder family and the whole review role is one wait in the log", () => {
  const d = tmp();
  const a = [agent("claude", "anthropic"), agent("codex", "openai")];
  const [c, t] = [cached(a), trust(a)];
  const lines: string[] = [];
  const cycle = () => limitWaits(d, c, t, ["review"], NOW, (l) => lines.push(l), "UTC");
  const kinds = () => lines.map((l) => l.split(" ")[0]);
  // codex under: anthropic builds wait (family key).
  week(d, "codex", 0.02);
  expect([...cycle().keys()]).toEqual(["review:anthropic"]);
  // claude drops too: the whole role waits, with no ended + waiting pair.
  week(d, "claude", 0.02);
  expect([...cycle().keys()]).toEqual(["review"]);
  expect(kinds()).toEqual(["waiting"]);
  // A fresh pass reads the file back and says nothing more.
  expect([...cycle().keys()]).toEqual(["review"]);
  expect(kinds()).toEqual(["waiting"]);
  // Back to a family: still one wait.
  week(d, "claude", 0.9);
  expect([...cycle().keys()]).toEqual(["review:anthropic"]);
  expect(kinds()).toEqual(["waiting"]);
  // It ends once.
  week(d, "codex", 0.9);
  expect(cycle().size).toBe(0);
  cycle();
  expect(kinds()).toEqual(["waiting", "weekly"]);
  expect(lines[1]).toStartWith("weekly limit wait ended (review:anthropic)");
  // A role wait that ends directly is one line each way too.
  week(d, "codex", 0.02);
  week(d, "claude", 0.02);
  cycle();
  week(d, "codex", 0.9);
  week(d, "claude", 0.9);
  cycle();
  expect(kinds()).toEqual(["waiting", "weekly", "waiting", "weekly"]);
});

test("a change between two builder families keeps both lines", () => {
  const d = tmp();
  const a = [agent("claude", "anthropic"), agent("codex", "openai"), agent("zed", "third")];
  const [c, t] = [cached(a), trust(a)];
  const lines: string[] = [];
  const cycle = () => limitWaits(d, c, t, ["review"], NOW, (l) => lines.push(l), "UTC");
  week(d, "codex", 0.02);
  week(d, "zed", 0.02);
  expect([...cycle().keys()]).toEqual(["review:anthropic"]);
  week(d, "codex", 0.9);
  week(d, "claude", 0.02);
  expect([...cycle().keys()]).toEqual(["review:openai"]);
  expect(lines.map((l) => l.split(" ")[0])).toEqual(["waiting", "waiting", "weekly"]);
});

test("review threshold changes update the logged wait once", () => {
  const d = tmp();
  const reviewer = agent("claude", "anthropic");
  reviewer.review_weekly_threshold = 0.15;
  const agents = [reviewer, agent("codex", "openai")];
  const [c, t] = [cached(agents), trust(agents)];
  week(d, "claude", 0.1);
  const lines: string[] = [];
  const cycle = () => limitWaits(d, c, t, ["review"], NOW, (l) => lines.push(l), "UTC");
  cycle();
  cycle();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("anthropic: 10 % left, under 15 %");
  reviewer.review_weekly_threshold = 0.2;
  cycle();
  cycle();
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain("under 20 %");
  reviewer.review_weekly_threshold = 0.05;
  cycle();
  cycle();
  expect(lines).toHaveLength(3);
  expect(lines[2]).toContain("weekly limit wait ended");
});
