/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// «Agents» without the hints it should have had: a quiet catalog is read
// again anyway, a machine that is gone leaves the page (or stays with the
// unsaved input, saying why), and a button-only edit counts as unsaved.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {dom, byLabel, settle, server} from "./agents-fixture.ts";
const {agentsSettings, timing} = await import("../assets/work/agents.ts");
const {normalizeAgent, agentBody} = await import("../assets/work/agents-api.ts");

const old = globalThis.document, oldTiming = structuredClone(timing);
let visit: AbortController;
beforeEach(() => { globalThis.document = dom(); visit = new AbortController(); });
afterEach(() => { visit.abort(); globalThis.document = old; Object.assign(timing, structuredClone(oldTiming)); });
const page = (api: any) => agentsSettings({api, signal: visit.signal});
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const reads = (s: any) => s.calls.filter((c: any) => c[1].endsWith("/agents") && c[0] === "GET").length;

test("a change whose hint never came shows up a while later on the same connection", async () => {
  timing.idle = 20;
  const s = server(), b = await page(s.api);
  s.state.quiet = true;
  s.elsewhere(list => { list[0].description = "Nobody told this page."; });
  await wait(80); await settle();
  expect(byLabel(b, "Description for Jev · claude-code").value).toBe("Nobody told this page.");
});

test("a machine that is gone leaves the page", async () => {
  const s = server(), b = await page(s.api);
  expect(b.textContent).toContain("Studio");
  s.state.gone = true; s.elsewhere(() => {}); await settle();
  expect(b.textContent).not.toContain("Studio");
  expect(b.textContent).toContain("No machines enrolled");
});

test("a machine that is gone keeps the unsaved input on screen and stops reading it", async () => {
  timing.retry = [10, 10, 10, 10]; timing.idle = 10;
  const s = server(), b = await page(s.api);
  byLabel(b, "Description for Jev · codex").value = "Mine.";
  s.state.gone = true; s.elsewhere(() => {}); await settle();
  expect(b.textContent).toContain("This machine is no longer available to you. Your unsaved input is kept here");
  expect(byLabel(b, "Description for Jev · codex").value).toBe("Mine.");
  const n = reads(s);
  await wait(60); await settle();
  expect(reads(s)).toBe(n);
});

test("a button-only edit is unsaved input the screen keeps", async () => {
  const s = server(), b: any = await page(s.api);
  expect(b.agentsDirty()).toBe(false);
  await byLabel(b, "Add an argument · codex").click();
  expect(b.agentsDirty()).toBe(true);
});

test("efforts all switched off stay off when read back", () => {
  const a = normalizeAgent({name: "codex", command: {program: "/opt/bin/codex-acp"}, family: "openai", description: "x"});
  expect(a.efforts).toEqual([]);
  expect(agentBody(a, 1).efforts).toEqual([]);
  expect(normalizeAgent({name: "x", efforts: ["high", "low"]}).efforts).toEqual(["low", "high"]);
});
