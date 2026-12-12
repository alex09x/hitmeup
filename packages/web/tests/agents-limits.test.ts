/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The limits of each agent in the global agents list: the subscription and
// key blocks, the 24 h Run share, the reason an agent takes no work, and
// the summary over the list.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {dom, all, settle, server} from "./agents-fixture.ts";
const {agentsSettings} = await import("../assets/work/agents.ts");
const {normalizeLimits} = await import("../assets/work/agents-api.ts");
const {subscriptionLines, inHours} = await import("../assets/work/agents-limits.ts");

const old = globalThis.document;
let visit: AbortController;
beforeEach(() => { globalThis.document = dom(); visit = new AbortController(); });
afterEach(() => { visit.abort(); globalThis.document = old; });

const soon = () => Math.floor(Date.now() / 1000) + 30 * 3600 + 600;
const runs = {total: 12, by_role: {build: 8, fix: 3, review: 1}, by_project: {alpha: 7, beta: 5}};
const sub = (extra: any = {}) => ({weekly_left: 42, resets_at: soon(), pace_per_hour: 1.5, forecast_left: 12, floor: 10, ...extra});
const key = (extra: any = {}) => ({budget_usd: 50, spent_usd: 12.5, left_usd: 37.5, rate_usd_per_hour: 0.8, state: "working", ...extra});

async function open(limits: Record<string, any>) {
  const s = server();
  for (const a of s.agents) if (limits[a.name]) a.limits = limits[a.name];
  const root = await agentsSettings({api: s.api, signal: visit.signal});
  await settle();
  const card = (name: string) => all(root).find(n => n.dataset?.key === name && n.className.includes("agent-card"));
  return {root, card};
}

test("a subscription card shows percent left, reset with 'in N h', pace, forecast balance and floor", async () => {
  const {card} = await open({"claude-code": {subscription: sub(), runs_24h: runs}});
  const text = card("claude-code").textContent;
  expect(text).toContain("Weekly limit: 42 % left");
  expect(text).toMatch(/Resets .+ · in 3[01] h/);
  expect(text).toContain("Recent pace: 1.5 % of the week per hour");
  expect(text).toContain("Forecast at the reset: 12 % left");
  expect(text).toContain("Floor: takes no work under 10 % left");
  expect(inHours(1, 1e12)).toBe("passed");
});

test("the forecast has no category in the ordinary case and says so when it runs out early", async () => {
  const plain = subscriptionLines(normalizeLimits({subscription: sub(), runs_24h: runs})!.subscription!, Date.now()).join("\n");
  expect(plain).toContain("Forecast at the reset: 12 % left");
  expect(plain).not.toMatch(/burns out|runs out/);
  const burns = subscriptionLines(normalizeLimits({subscription: sub({forecast_kind: "burns_out"}), runs_24h: runs})!.subscription!, Date.now()).join("\n");
  expect(burns).toContain("burns out");
  const {card} = await open({codex: {subscription: sub({forecast_left: -8, forecast_kind: "runs_out_early", forecast_hours: 5}), runs_24h: runs}});
  const text = card("codex").textContent;
  expect(text).toContain("Forecast at the reset: -8 % left · runs out 5 h early");
  expect(text).not.toContain("burns out");
});

test("a key card shows budget, spent, left, $/h, bonus expiry, and working or switched off with the reason", async () => {
  const bonus = soon();
  const {card} = await open({
    "claude-code": {key_budget: key({bonus_until: bonus}), runs_24h: runs},
    codex: {key_budget: key({state: "off", off_reason: "credit_ended", left_usd: 0}), runs_24h: runs},
  });
  const a = card("claude-code").textContent;
  expect(a).toContain("Budget $50 · spent $12.5 · left $37.5");
  expect(a).toContain("Spend rate: $0.8 per hour");
  expect(a).toContain("Bonus until " + new Date(bonus * 1000).toLocaleString());
  expect(a).toContain("Key working");
  const b = card("codex").textContent;
  expect(b).toContain("Key switched off: credit ended");
  expect(b).not.toContain("Bonus until");
});

test("the 24 h Run share is shown by role and by project", async () => {
  const {card} = await open({"claude-code": {subscription: sub(), runs_24h: runs}});
  const text = card("claude-code").textContent;
  expect(text).toContain("Runs in 24 h: 12");
  expect(text).toContain("By role: build 8, fix 3, review 1");
  expect(text).toContain("By project: alpha 7, beta 5");
});

test("the reason an agent takes no work is shown for floor, budget and pace, and only when held", async () => {
  const held = (reason: string, text: string) => ({subscription: sub(), runs_24h: runs, held: {reason, text}});
  const {card} = await open({"claude-code": held("floor", "8 % left is under the 10 % floor"), codex: {subscription: sub(), runs_24h: runs}});
  expect(card("claude-code").textContent).toContain("Takes no work: 8 % left is under the 10 % floor");
  expect(card("codex").textContent).not.toContain("Takes no work");
  for (const [reason, text] of [["budget", "the dollar budget is used up"], ["pace", "spending too fast for the week"]]) {
    const again = await open({"claude-code": held(reason, text)});
    expect(again.card("claude-code").textContent).toContain("Takes no work: " + text);
  }
});

test("the summary counts held-back agents and totals, and a card without limits is as before", async () => {
  const {root, card} = await open({"claude-code": {subscription: sub(), runs_24h: runs, held: {reason: "pace", text: "too fast"}}});
  const text = root.textContent;
  expect(text).toContain("1 of 2 agents held back: claude-code");
  expect(text).toContain("Runs in 24 h: 12");
  expect(text).toContain("weekly left 42 %");
  expect(card("codex").textContent).not.toContain("Limits");
  expect(all(card("codex")).some(n => n.className.includes("agent-limits"))).toBe(false);
  const none = await open({});
  expect(all(none.root).some(n => n.className.includes("agent-summary") || n.className.includes("agent-limits"))).toBe(false);
  expect(normalizeLimits(undefined)).toBeNull();
  expect(normalizeLimits({runs_24h: {total: "x", by_role: 3}})!.runs_24h).toEqual({total: 0, by_role: [], by_project: []});
});
