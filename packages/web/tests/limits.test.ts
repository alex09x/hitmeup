/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The weekly limits of a machine as text, and on the card of a machine in
// Settings: known, unknown and reset weeks, and what a refresh must keep.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {plugin} from "bun";
plugin({name: "limits-public-modules", setup(build) {
  build.onResolve({filter: /worker-ui\.mjs$/}, () => ({path: import.meta.dir + "/../assets/work/worker-ui.ts"}));
}});
const {limitLine, limitLines} = await import("../assets/work/route-text.ts");
const {machineSettings} = await import("../assets/work/worker-settings.ts");
const {dom, all, buttonText, settle} = await import("./agents-fixture.ts");

const old = globalThis.document;
beforeEach(() => { globalThis.document = dom(); });
afterEach(() => { globalThis.document = old; });

const now = 1_800_000_000_000;
const at = (s: number) => new Date(s * 1000).toLocaleString();
const week = {tool: "claude", left: 0.62, resets_at: 1_800_100_000, read_at: 1_799_999_000};

test("a known week shows the share left, the reset and the update time in the local zone", () => {
  const l = limitLine(week, now);
  expect(l.state).toBe("known");
  expect(l.text).toBe(["Claude", "62 % of the week left", "resets " + at(1_800_100_000), "updated " + at(1_799_999_000)].join(" · "));
});

test("pace fields: rate, signed forecast and Run shares show when present, nothing when absent", () => {
  const pace = {...week, spend_rate: 0.012, forecast: 0.2, run_share: 0.35, build_fix_share: 0.5};
  const text = limitLine(pace, now).text;
  expect(text).toContain("rate 1.2 % of the week per hour");
  expect(text).toContain("20 % projected remaining at reset");
  expect(text).toContain("35 % of Runs in 24 h");
  expect(text).toContain("50 % of build/fix Runs in 24 h");
  expect(limitLine({...week, forecast: -1.8}, now).text).toContain("180 % short · runs out before the reset");
  expect(limitLine({...week, forecast: -0.0001}, now).text).toContain("0 % short · runs out before the reset");
  expect(limitLine(week, now).text).not.toContain("rate");
  expect(limitLine(week, now).text).not.toContain("Runs in");
});

test("the weekly forecast reads as a percent: remaining at the reset, zero, or a shortfall that runs out before it", () => {
  expect(limitLine({...week, forecast: 0.125}, now).text).toContain("12.5 % projected remaining at reset");
  expect(limitLine({...week, forecast: 0}, now).text).toContain("0 % projected remaining at reset");
  expect(limitLine({...week, forecast: -0.125}, now).text).toContain("12.5 % short · runs out before the reset");
  expect(limitLine({...week, forecast: -0.125}, now).text).not.toContain("projected remaining");
  // Rounded to one decimal place, never clamped: 0.6666 is 66.7 %, -1.5 is 150 % short.
  expect(limitLine({...week, forecast: 0.6666}, now).text).toContain("66.7 % projected remaining at reset");
  expect(limitLine({...week, forecast: -1.5}, now).text).toContain("150 % short");
  // The forecast is an extra part of a known week only; unknown and reset weeks keep their wording.
  expect(limitLine({tool: "codex", forecast: 0.125}, now).text).not.toContain("projected");
  expect(limitLine({...week, resets_at: 1_799_999_500, forecast: 0.125}, now).text).not.toContain("projected");
});

test("a budget shows left of budget, the rate, the estimate share, the expiry and the off reason", async () => {
  const {budgetLine, showLimits} = await import("../assets/work/route-text.ts");
  const {Element} = await import("./agents-fixture.ts");
  const b = {agent: "api-a", budget_usd: 200, spent_usd: 20, estimated_usd: 5, left_usd: 180, spend_rate_usd_per_hour: 1.25, expires_at: 1_800_100_000, forecast: 12.5};
  const text = budgetLine(b).text;
  expect(text).toContain("api-a");
  expect(text).toContain("$180 left of $200 budget");
  expect(text).toContain("rate $1.25 per hour");
  expect(text).toContain("25 % of the spend is an estimate");
  expect(text).toContain("credit ends " + at(1_800_100_000));
  expect(text).not.toContain("switched off");
  expect(budgetLine({...b, left_usd: 3, off: "the credit is exhausted"}).text).toContain("switched off: the credit is exhausted");
  // Subscriptions get nothing extra: no budget text without budgets.
  expect(limitLine(week, now).text).not.toContain("budget");
  const host = new Element("div");
  showLimits(host as any, [week], "note", () => now, [b]);
  expect(host.textContent).toContain("62 % of the week left");
  expect(host.textContent).toContain("$180 left of $200 budget");
  const plain = new Element("div");
  showLimits(plain as any, [week], "note", () => now);
  expect(plain.textContent).not.toContain("budget");
});

test("an unknown limit says so and shows no share", () => {
  for (const l of [{tool: "codex"}, {tool: "codex", left: null, read_at: 1_799_999_000}]) {
    const line = limitLine(l, now);
    expect(line.state).toBe("unknown");
    expect(line.text).toContain("limit not known yet");
    expect(line.text).not.toContain("%");
  }
  expect(limitLine({tool: "codex", read_at: 1_799_999_000}, now).text).toContain("updated " + at(1_799_999_000));
});

test("an unknown share keeps the reset time the server gave", () => {
  const line = limitLine({tool: "claude", left: null, resets_at: 1_800_100_000, read_at: 1_799_999_000}, now);
  expect(line.state).toBe("unknown");
  expect(line.text).toBe(["Claude", "limit not known yet", "resets " + at(1_800_100_000), "updated " + at(1_799_999_000)].join(" · "));
});

test("a reset time that has passed never shows the old share as current", () => {
  const line = limitLine({...week, resets_at: 1_799_999_500}, now);
  expect(line.state).toBe("reset");
  expect(line.text).toContain("the week has reset, waiting for new data");
  expect(line.text).not.toContain("62");
  expect(line.text).toContain("last updated " + at(1_799_999_000));
});

test("a paused provider names its threshold; a missing reset is said", () => {
  expect(limitLine({...week, paused: true, threshold: 0.05}, now).text).toContain("no new Runs under 5 %");
  expect(limitLine({tool: "claude", left: 0.5}, now).text).toContain("reset time not known");
});

test("a machine without limits says nothing is reported; Claude comes first", () => {
  expect(limitLines(undefined, now)[0].text).toContain("not reported by this machine yet");
  expect(limitLines([{tool: "codex", left: 0.2}, week], now).map(l => l.tool)).toEqual(["claude", "codex"]);
});

test("an open page turns a known share into the reset notice when the reset time arrives", async () => {
  const {showLimits} = await import("../assets/work/route-text.ts");
  const {Element} = await import("./agents-fixture.ts");
  const host = new Element("div");
  let clock = Date.now();
  showLimits(host as any, [{tool: "claude", left: 0.4, resets_at: Math.floor(clock / 1000) + 1, read_at: 1}], "note", () => clock);
  expect(host.textContent).toContain("40 % of the week left");
  clock += 5000;
  await new Promise(r => setTimeout(r, 1500));
  expect(host.textContent).toContain("the week has reset, waiting for new data");
  expect(host.textContent).not.toContain("40 %");
});

test("a refresh that keeps the limit block moves the new data and timer to it; the old reset time cannot overwrite fresh values", async () => {
  const {showLimits} = await import("../assets/work/route-text.ts");
  const {Element} = await import("./agents-fixture.ts");
  const sec = Math.floor(Date.now() / 1000);
  const oldHost = new Element("div"), newHost = new Element("div");
  showLimits(oldHost as any, [{tool: "claude", left: 0.4, resets_at: sec + 1, read_at: 1}], "note");
  showLimits(newHost as any, [{tool: "claude", left: 0.9, resets_at: sec + 3600, read_at: 2}], "note");
  (oldHost as any).limitsLive.take((newHost as any).limitsLive);
  expect(oldHost.textContent).toContain("90 % of the week left");
  await new Promise(r => setTimeout(r, 1800));
  expect(oldHost.textContent).toContain("90 % of the week left");
  expect(oldHost.textContent).not.toContain("the week has reset");
  expect(newHost.textContent).toContain("90 %");
});

const machine = (limits?: any[]) => ({id: "w1", name: "Mac", report: {templates: [], recipes: [], ...(limits ? {limits} : {})}});

test("the card of a machine shows each provider apart from the report table", async () => {
  const root = await machineSettings({api: async () => ({items: [machine([{...week, resets_at: 4_000_000_000}, {tool: "codex"}])]})});
  const lines = all(root).filter(n => n.dataset?.state);
  expect(lines.map(n => n.dataset.state)).toEqual(["known", "unknown"]);
  expect(root.textContent).toContain("Weekly limits");
  expect(root.textContent).toContain("62 % of the week left");
  expect(root.textContent).toContain("Codex · limit not known yet");
});

test("a revoke being asked holds the zone against a live refresh; cancelling lets go", async () => {
  const root = await machineSettings({api: async () => ({items: [machine()]})});
  const zone = all(root).find(n => n.dataset?.action === "machine-revoke:w1");
  expect(zone.keepOnRefresh()).toBe(false);
  await buttonText(root, "Revoke machine").click();
  expect(zone.keepOnRefresh()).toBe(true);
  await buttonText(root, "Cancel").click();
  expect(zone.keepOnRefresh()).toBe(false);
  expect(all(root).find(n => n.dataset?.key === "machine:w1")).toBeDefined();
});

test("a failed revoke stays held with its error", async () => {
  const root = await machineSettings({api: async (_p: string, o: any = {}) => {
    if (o.method === "DELETE") throw new Error("offline");
    return {items: [machine()]};
  }});
  const zone = all(root).find(n => n.dataset?.action === "machine-revoke:w1");
  await buttonText(root, "Revoke machine").click();
  await buttonText(root, "Confirm revoke").click(); await settle();
  expect(zone.textContent).toContain("offline");
  expect(zone.keepOnRefresh()).toBe(true);
});

test("a limit block that waits detached for its page shows the reset notice when it is mounted after the reset", async () => {
  const {showLimits} = await import("../assets/work/route-text.ts");
  const {Element} = await import("./agents-fixture.ts");
  Object.defineProperty(Element.prototype, "isConnected", {get: () => false, configurable: true});
  try {
    const sec = Math.floor(Date.now() / 1000);
    const host = new Element("div");
    showLimits(host as any, [{tool: "claude", left: 0.4, resets_at: sec + 1, read_at: 1}], "note");
    expect(host.textContent).toContain("40 % of the week left");
    await new Promise(r => setTimeout(r, 1600)); // the reset arrives while the block is detached
    expect(host.textContent).toContain("the week has reset, waiting for new data");
    expect(host.textContent).not.toContain("40 %");
    const late = new Element("div");
    showLimits(late as any, [{tool: "claude", left: 0.4, resets_at: sec - 5, read_at: 1}], "note");
    expect(late.textContent).toContain("the week has reset");
  } finally { delete (Element.prototype as any).isConnected; }
});

test("after a gap in the stream the open Machines page and the Team of a project read again", async () => {
  const {rereadAfterGap} = await import("../assets/work/route-text.ts");
  expect(rereadAfterGap({view: "settings", tab: "machines"}, true)).toBe("machines");
  expect(rereadAfterGap({view: "settings", project: "p", tab: "team"}, true)).toBe("live");
  expect(rereadAfterGap({view: "settings", tab: "machines"}, false)).toBe("");
  expect(rereadAfterGap({view: "settings", tab: "appearance"}, true)).toBe("");
  expect(rereadAfterGap({view: "board", project: "p"}, true)).toBe("");
});

test("a failed live read of the machines throws, so the shown cards stay; a first read still shows the error", async () => {
  const down = async () => { throw new Error("offline"); };
  await expect(machineSettings({api: down, refreshing: true} as any)).rejects.toThrow("offline");
  const first = await machineSettings({api: down} as any);
  expect(first.textContent).toContain("offline");
});

test("a limit block mounted after its reset, with its timer late, is drawn true on mount", async () => {
  const {showLimits, refreshLimits} = await import("../assets/work/route-text.ts");
  const {Element} = await import("./agents-fixture.ts");
  const host = new Element("div");
  let clock = 1_000_000_000_000;
  showLimits(host as any, [{tool: "claude", left: 0.4, resets_at: clock / 1000 + 60, read_at: 1}], "note", () => clock);
  expect(host.textContent).toContain("40 % of the week left");
  clock += 120_000; // the reset passed; the timer has not run
  expect(host.textContent).toContain("40 %");
  refreshLimits({querySelectorAll: () => [host]});
  expect(host.textContent).toContain("the week has reset");
  expect(host.textContent).not.toContain("40 %");
  (host as any).limitsLive.stop();
});

test("a refresh of the machines that fails with 403 or 404 throws too, so the cards are kept", async () => {
  for (const status of [403, 404]) {
    const down = async () => { throw Object.assign(new Error("denied"), {status}); };
    await expect(machineSettings({api: down, refreshing: true} as any)).rejects.toThrow("denied");
  }
  const {readFileSync} = await import("node:fs");
  const app = readFileSync(new URL("../assets/work/app.mjs", import.meta.url), "utf8");
  expect(app).toContain('mode==="machines"||(mode==="live"&&e.status!==403&&e.status!==404)');
});
