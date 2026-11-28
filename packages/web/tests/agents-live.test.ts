/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Live updates of «Agents»: every open page follows each change, keeps what
// is being edited, and reads again when a hint was missed or a read failed.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {dom, byLabel, settle, server} from "./agents-fixture.ts";
const {agentsSettings, timing} = await import("../assets/work/agents.ts");
const {agentsChanged, listenerCount} = await import("../assets/work/agents-api.ts");

const old = globalThis.document, oldTiming = structuredClone(timing);
let visit: AbortController;
beforeEach(() => { globalThis.document = dom(); visit = new AbortController(); });
afterEach(() => { visit.abort(); globalThis.document = old; Object.assign(timing, structuredClone(oldTiming)); });
const page = (api: any) => agentsSettings({api, signal: visit.signal});
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

test("a change saved in one page appears in another without reload", async () => {
  const s = server(), a = await page(s.api), b = await page(s.api);
  byLabel(a, "Enabled · codex").checked = false;
  await byLabel(a, "Save agent · codex").click(); await settle();
  expect(b.textContent).toContain("Switched off");
  expect(byLabel(b, "Enabled · codex").checked).toBe(false);
  // The machine's approval reaches both pages too.
  s.approve("codex"); await settle();
  for (const p of [a, b]) expect(p.textContent).not.toContain("hmu worker trust agent codex");
});

test("a page being edited keeps its input and puts only its edits over the newer agent", async () => {
  const s = server(), a = await page(s.api), b = await page(s.api);
  byLabel(b, "Description for Jev · codex").value = "Reviews Rust.";
  await byLabel(b, "Add an argument · codex").click();
  byLabel(a, "Family · codex").value = "openai-next";
  await byLabel(a, "Save agent · codex").click(); await settle();
  expect(byLabel(b, "Description for Jev · codex").value).toBe("Reviews Rust.");
  expect(byLabel(b, "Argument 2 · codex").value).toBe("");
  expect(b.textContent).toContain("This agent changed in another page. Your unsaved edits stay");
  await byLabel(b, "Save agent · codex").click(); await settle();
  const codex = s.agents.find(x => x.name === "codex");
  expect(codex.family).toBe("openai-next");
  expect(codex.description).toBe("Reviews Rust.");
  expect(codex.command.args).toEqual(["--quiet", ""]);
  expect(a.textContent).toContain("/opt/bin/codex-acp --quiet ''");
  // Unsaved limits stay through a live update too.
  byLabel(b, "Most runs at once on Studio").value = "9";
  s.elsewhere(list => { list[0].enabled = false; }); await settle();
  expect(byLabel(b, "Most runs at once on Studio").value).toBe("9");
});

test("a save after a change no hint told reads again and still lands", async () => {
  const s = server(), b = await page(s.api);
  byLabel(b, "Description for Jev · claude-code").value = "Plans too.";
  s.state.quiet = true;
  s.elsewhere(list => { list[0].enabled = false; });
  s.state.quiet = false;
  await byLabel(b, "Save agent · claude-code").click(); await settle();
  const puts = s.calls.filter(c => c[0] === "PUT");
  expect(puts.map(c => c[2].if_rev)).toEqual([3, 4]);
  expect(s.agents[0]).toMatchObject({enabled: false, description: "Plans too."});
});

test("an agent deleted elsewhere keeps the unsaved edits, to add it again", async () => {
  const s = server(), b = await page(s.api);
  byLabel(b, "Description for Jev · codex").value = "Mine.";
  s.elsewhere(list => { list.splice(1, 1); }); await settle();
  expect(b.textContent).toContain("This agent was deleted in another page.");
  expect(byLabel(b, "Description for Jev · codex").value).toBe("Mine.");
  await byLabel(b, "Add again · codex").click(); await settle();
  expect(s.agents.find(x => x.name === "codex")).toMatchObject({description: "Mine.", command: {program: "/opt/bin/codex-acp", args: ["--quiet"]}});
  expect(b.textContent).not.toContain("was deleted in another page");
});

test("a hint that comes while the section is first read is not dropped", async () => {
  const s = server();
  let first = true;
  const slow = async (path: string, o: any) => {
    const read = s.api(path, o);
    if (first && path.endsWith("/agents")) {
      first = false; const v = await read;
      s.elsewhere(list => { list[0].description = "Changed meanwhile."; });
      return v;
    }
    return read;
  };
  const b = await page(slow); await settle();
  expect(byLabel(b, "Description for Jev · claude-code").value).toBe("Changed meanwhile.");
});

test("a failed read is tried again while the stream stays connected", async () => {
  timing.retry = [60, 60, 60, 60];
  const s = server(), b = await page(s.api);
  s.state.failReads = 2;
  s.elsewhere(list => { list[0].description = "After the outage."; }); await settle();
  expect(b.textContent).toContain("The server is busy.");
  expect(b.textContent).toContain("reading again");
  await wait(250); await settle();
  expect(byLabel(b, "Description for Jev · claude-code").value).toBe("After the outage.");
  expect(b.textContent).not.toContain("The server is busy.");
  // A missed hint (the stream came back) reads again too.
  s.state.quiet = true; s.elsewhere(list => { list[0].description = "While away."; }); s.state.quiet = false;
  agentsChanged({reset: true}); await settle();
  expect(byLabel(b, "Description for Jev · claude-code").value).toBe("While away.");
});

test("a running check is followed until it ends, even without a hint", async () => {
  timing.checking = 5;
  const s = server(), b = await page(s.api);
  await byLabel(b, "Check connection · claude-code").click(); await settle();
  s.state.quiet = true;
  s.machineAnswers("c1", {answered: true, version: "1.0", models: [], efforts: ["medium"]});
  await wait(30); await settle();
  expect(b.textContent).toContain("Answered · version 1.0");
  s.state.quiet = false;
});

test("a section stops listening when its visit ends", async () => {
  const before = listenerCount(), s = server();
  await page(s.api);
  expect(listenerCount()).toBe(before + 1);
  visit.abort();
  expect(listenerCount()).toBe(before);
});
