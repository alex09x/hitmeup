/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine report carries the roles that wait for a weekly limit (the
// server shows them on the Tickets they hold back): the awaited agents with
// their providers and resets, an unknown reset left out, and nothing once an
// agent is above its threshold or a week has reset.

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest, WorkerReport } from "@hitmeup/proto";
import { save } from "../src/route-quota.ts";
import type { Cached } from "../src/worker-catalog.ts";
import { addWaits } from "../src/worker-limit-wait.ts";
import { Policy } from "../src/worker-policy.ts";

const NOW = 1_800_000_000_000;
const RESET = NOW / 1000 + 3600;

const agent = (name: string, family: string): Agent => ({
  name,
  command: { program: name === "claude" ? "claude-agent-acp" : "codex-acp", args: [] },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position: 0,
  models: [{ id: "m", enabled: true, description: "", aliases: [], gone: false }],
  efforts: ["low", "medium", "high"],
  fallback_model: "m",
  weekly_threshold: 0.1,
});

const solo = [agent("codex", "openai")];
const cached = (agents: Agent[]): Cached => ({
  rev: 1,
  catalog: { agents, concurrency: { total: 4, per_agent: {} }, effort_descriptions: {} },
  awaiting: [],
  revs: {},
  unconnected: {},
});
const trusted = (agents: Agent[]) => {
  const p = Policy.parse({});
  for (const a of agents) p.trust.agents[a.name] = commandDigest(a.command, a.name);
  return p.trust;
};
const week = (d: string, left: number, resets: number | null) =>
  save(d, "codex", { weekly_left: left, resets_at: resets, at: NOW });

function waits(d: string, now = NOW, agents = solo) {
  const r: Record<string, unknown> = {};
  addWaits(r, d, cached(agents), trusted(agents), now);
  return r.waits as { role: string; family?: string }[] | undefined;
}

test("a held agent is reported with its provider and reset, and the report is valid", () => {
  const d = mkdtempSync(join(tmpdir(), "hmu-wait-report-"));
  week(d, 0.02, RESET);
  const r: Record<string, unknown> = {
    recipes: [],
    templates: [],
    slot: 1,
    active: null,
  };
  addWaits(r, d, cached(solo), trusted(solo), NOW);
  expect((r.waits as { role: string }[]).map((w) => w.role)).toEqual(["shape", "build", "review"]);
  expect((r.waits as unknown[])[1]).toEqual({
    role: "build",
    agents: [{ agent: "codex", provider: "codex", resets_at: RESET }],
    resets_at: RESET,
  });
  expect(WorkerReport.safeParse(r).success).toBe(true);
});

test("an unknown reset is left out; a raised week or a reset clears the waits", () => {
  const d = mkdtempSync(join(tmpdir(), "hmu-wait-report-"));
  week(d, 0.02, null);
  const r: Record<string, unknown> = {};
  addWaits(r, d, cached(solo), trusted(solo), NOW);
  expect((r.waits as Record<string, unknown>[])[1]).toEqual({
    role: "build",
    agents: [{ agent: "codex", provider: "codex" }],
  });
  week(d, 0.5, RESET);
  expect(waits(d)).toBeUndefined();
  week(d, 0.02, RESET);
  expect(waits(d, RESET * 1000 + 1)).toBeUndefined();
});

test("without a catalog nothing waits", () => {
  const d = mkdtempSync(join(tmpdir(), "hmu-wait-report-"));
  week(d, 0.02, RESET);
  const r: Record<string, unknown> = {};
  addWaits(r, d, undefined, trusted(solo), NOW);
  expect(r.waits).toBeUndefined();
});

test("a review held for one builder family is reported with that family", () => {
  const d = mkdtempSync(join(tmpdir(), "hmu-wait-report-"));
  const both = [agent("claude", "anthropic"), agent("codex", "openai")];
  week(d, 0.02, RESET);
  // Anthropic builds can only be reviewed by the held codex; openai builds go to claude.
  const w = waits(d, NOW, both);
  expect(w?.map((x) => [x.role, x.family])).toEqual([["review", "anthropic"]]);
});
