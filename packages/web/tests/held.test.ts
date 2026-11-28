/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A provider a machine holds back: the note's text, its life on an open page
// (it goes at the reset time, a refresh keeps it in place) and the draft.
import {test, expect, beforeEach, afterEach} from "bun:test";
const {heldText, heldNow, showHeld} = await import("../assets/work/route-text.ts");
const {Element, dom} = await import("./agents-fixture.ts");

const old = globalThis.document;
beforeEach(() => { globalThis.document = dom(); });
afterEach(() => { globalThis.document = old; });

const at = (s: number) => new Date(s * 1000).toLocaleString();
const codex = {tool: "codex", machine: "mac-1", left: 0.03, threshold: 0.05, resets_at: 1_800_100_000};

test("the note names the provider, the machine, the share, the threshold and the local time", () => {
  expect(heldText(codex)).toBe("mac-1 holds back Codex: 3 % of the week left, under the 5 % threshold. New Runs do not go to Codex until " + at(1_800_100_000) + ".");
});

test("a machine of another owner is 'A machine'; an unknown reset time is said", () => {
  const text = heldText({...codex, machine: null, resets_at: null});
  expect(text.startsWith("A machine holds back Codex")).toBe(true);
  expect(text).toContain("the reset time is not known");
  expect(text).not.toContain("mac-1");
  expect(text).not.toContain("until");
});

test("a note whose reset time has passed is not shown", () => {
  expect(heldNow([codex], 1_800_000_000_000)).toHaveLength(1);
  expect(heldNow([codex], 1_800_100_000_000)).toHaveLength(0);
  expect(heldNow([{...codex, resets_at: null}], 9_000_000_000_000)).toHaveLength(1);
  expect(heldNow(undefined, 0)).toEqual([]);
});

test("an open page drops the note at the reset time without a reload", async () => {
  const host = new Element("div");
  let clock = Date.now();
  showHeld(host as any, [{...codex, resets_at: Math.floor(clock / 1000) + 1}], "note", () => clock);
  expect(host.textContent).toContain("holds back Codex");
  clock += 5000;
  await new Promise(r => setTimeout(r, 1500));
  expect(host.textContent).toBe("");
});

test("a refresh moves the new notes to the kept host: one appears, the old timer cannot bring it back", async () => {
  const sec = Math.floor(Date.now() / 1000);
  const oldHost = new Element("div"), newHost = new Element("div");
  showHeld(oldHost as any, [], "note");
  expect(oldHost.textContent).toBe("");
  showHeld(newHost as any, [{...codex, resets_at: sec + 3600}], "note");
  (oldHost as any).limitsLive.take((newHost as any).limitsLive);
  expect(oldHost.textContent).toContain("holds back Codex");
  // The held provider recovers: the next refresh clears the note.
  const empty = new Element("div");
  showHeld(empty as any, [], "note");
  (oldHost as any).limitsLive.take((empty as any).limitsLive);
  expect(oldHost.textContent).toBe("");
  (oldHost as any).limitsLive.stop();
  (newHost as any).limitsLive.stop();
});
