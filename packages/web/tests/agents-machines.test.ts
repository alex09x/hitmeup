/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// «Agents» finds a newly available machine after a stream reset or a failed
// first read, and keeps each deleted agent's draft apart, even when two
// deleted agents had the same name.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {dom, all, byLabel, settle, server} from "./agents-fixture.ts";
const {agentsSettings, timing} = await import("../assets/work/agents.ts");
const {agentsChanged} = await import("../assets/work/agents-api.ts");

const old = globalThis.document, oldTiming = structuredClone(timing);
let visit: AbortController;
beforeEach(() => { globalThis.document = dom(); visit = new AbortController(); });
afterEach(() => { visit.abort(); globalThis.document = old; Object.assign(timing, structuredClone(oldTiming)); });
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const aborted = () => Object.assign(new Error("The read was stopped."), {name: "AbortError"});

// The fixture's server, with a second machine that may appear, a machine
// list that may fail, and reads that honour their signal as fetch does.
function twoMachines() {
  const s = server(), more = {second: false, failList: 0};
  async function api(path: string, o: any = {}) {
    if (o.signal?.aborted) throw aborted();
    if (path === "/me/agent-machines") {
      if (more.failList > 0) { more.failList--; throw Object.assign(new Error("The server is busy."), {status: 503}); }
      const v = await s.api(path, o);
      if (more.second) v.items.push({id: "w2", name: "Laptop", can_edit: true});
      return v;
    }
    if (path === "/me/agent-machines/w2/agents") return {worker_id: "w2", rev: 1, agents: [], concurrency: {total: 1, per_agent: {}}, checks: {}, can_edit: true};
    return s.api(path, o);
  }
  return {s, more, api};
}

test("after a stream reset aborts the draw, a newly available machine still shows up", async () => {
  const {s, more, api} = twoMachines(), draw = new AbortController();
  const b = await agentsSettings({api, signal: visit.signal, readSignal: draw.signal});
  // The section holds a draft, so the screen keeps it through the reset.
  byLabel(b, "Description for Jev · codex").value = "Mine.";
  draw.abort(); agentsChanged({reset: true}); await settle();
  more.second = true; agentsChanged({machines: ["w2"]}); await settle();
  expect(b.textContent).toContain("Laptop");
  expect(byLabel(b, "Description for Jev · codex").value).toBe("Mine.");
  expect(s.calls.length).toBeGreaterThan(0);
});

test("after a failed first machine list, the list is still read now and then", async () => {
  timing.retry = [10, 10, 10, 10]; timing.machines = 20;
  const {more, api} = twoMachines();
  more.failList = 1;
  const b = await agentsSettings({api, signal: visit.signal});
  expect(b.textContent).toContain("The server is busy.");
  await wait(40); await settle();
  expect(b.textContent).toContain("Studio");
  // A machine whose hint this page never got appears on the next round.
  more.second = true;
  await wait(60); await settle();
  expect(b.textContent).toContain("Laptop");
});

test("two deleted agents of the same name keep their own drafts", async () => {
  const s = server(), b = await agentsSettings({api: s.api, signal: visit.signal});
  const copy = structuredClone(s.agents[0]);
  byLabel(b, "Description for Jev · claude-code").value = "First draft.";
  s.elsewhere(list => { list.splice(0, 1); }); await settle();
  s.elsewhere(list => { list.push({...structuredClone(copy), description: "Again."}); }); await settle();
  byLabel(b, "Description for Jev · claude-code").value = "Second draft.";
  s.elsewhere(list => { list.splice(list.findIndex(a => a.name === "claude-code"), 1); }); await settle();
  const drafts = all(b).filter(v => v.attributes["aria-label"] === "Description for Jev · claude-code").map(v => v.value);
  expect(drafts).toEqual(["First draft.", "Second draft."]);
  // Discarding one leaves the other.
  await all(b).find(v => v.attributes["aria-label"] === "Discard edits · claude-code").click(); await settle();
  const left = all(b).filter(v => v.attributes["aria-label"] === "Description for Jev · claude-code").map(v => v.value);
  expect(left).toEqual(["Second draft."]);
});
