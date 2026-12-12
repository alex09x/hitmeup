/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The limit history through a restart of the worker, and its rebuild from
// limits.json when limits-history.json is missing, empty or unreadable.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HISTORY_FILE, history, mergeSamples, save, stored } from "../src/route-quota.ts";

const D = 24 * 3600 * 1000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const dir = () => mkdtempSync(join(tmpdir(), "restart-"));
const week = (left: number, at: number) => ({ weekly_left: left, resets_at: NOW / 1000 + D, at });
const file = (c: string, name = HISTORY_FILE) => join(c, "worker", name);
const raw = (c: string) => JSON.parse(readFileSync(file(c), "utf8")) as { at: number }[];

test("c1: samples written with save() are returned again from the same directory after a restart", () => {
  const c = dir();
  save(c, "claude", week(0.8, NOW - 3000));
  save(c, "claude", week(0.7, NOW - 2000));
  save(c, "codex", week(0.9, NOW - 1000));
  // A restarted worker has no memory of its own: it reads the directory again.
  const again = `${c}`;
  expect(history(again, "claude").map((s) => s.weekly_left)).toEqual([0.8, 0.7]);
  expect(history(again, "codex").map((s) => s.weekly_left)).toEqual([0.9]);
  // And its next reading goes on after them.
  save(again, "claude", week(0.6, NOW));
  expect(history(again, "claude").map((s) => s.weekly_left)).toEqual([0.8, 0.7, 0.6]);
});

test("c2: a missing limits-history.json is rebuilt from limits.json, one sample per provider, and written again", () => {
  const c = dir();
  save(c, "claude", week(0.5, NOW - 2000));
  save(c, "codex", week(0.9, NOW - 1000));
  rmSync(file(c));
  const claude = history(c, "claude");
  expect(claude).toEqual([{ tool: "claude", ...week(0.5, NOW - 2000) }]);
  expect(history(c, "codex")).toEqual([{ tool: "codex", ...week(0.9, NOW - 1000) }]);
  expect(raw(c)).toHaveLength(2);
  // The next reading is appended to the rebuilt file.
  save(c, "claude", week(0.4, NOW));
  expect(history(c, "claude").map((s) => s.weekly_left)).toEqual([0.5, 0.4]);
});

test("c2: a save with the history lost seeds it from the reading it replaces", () => {
  const c = dir();
  save(c, "claude", week(0.5, NOW - 2000));
  rmSync(file(c));
  save(c, "claude", week(0.4, NOW));
  expect(history(c, "claude").map((s) => s.weekly_left)).toEqual([0.5, 0.4]);
});

test("rebuilding preserves providers whose last readings are more than eight days apart", () => {
  const c = dir();
  save(c, "claude", week(0.5, NOW - 9 * D));
  save(c, "codex", week(0.9, NOW));
  rmSync(file(c));
  expect(history(c, "claude")).toEqual([{ tool: "claude", ...week(0.5, NOW - 9 * D) }]);
  expect(history(c, "codex")).toEqual([{ tool: "codex", ...week(0.9, NOW) }]);
  expect(raw(c)).toHaveLength(2);
});

test("c2: an empty history file is rebuilt too; with no limits.json nothing is invented", () => {
  const c = dir();
  save(c, "claude", week(0.5, NOW - 2000));
  writeFileSync(file(c), "[]");
  expect(history(c, "claude")).toHaveLength(1);
  const none = dir();
  mkdirSync(join(none, "worker"));
  expect(history(none, "claude")).toEqual([]);
  expect(existsSync(file(none))).toBe(false);
});

test("c3: seeding never overwrites or duplicates a history that has samples", () => {
  const c = dir();
  save(c, "claude", week(0.8, NOW - 3000));
  save(c, "claude", week(0.7, NOW - 2000));
  save(c, "claude", week(0.6, NOW - 1000));
  const before = readFileSync(file(c), "utf8");
  // limits.json holds the last reading, which is already a sample.
  expect(history(c, "claude")).toHaveLength(3);
  expect(history(c, "codex")).toEqual([]);
  expect(readFileSync(file(c), "utf8")).toBe(before);
  expect(stored(c, "claude", NOW)?.weekly_left).toBe(0.6);
});

test("c3: an unparseable file is kept as limits-history.json.bad and a seeded file replaces it", () => {
  const c = dir();
  save(c, "claude", week(0.5, NOW - 2000));
  writeFileSync(file(c), "{not json");
  expect(history(c, "claude").map((s) => s.weekly_left)).toEqual([0.5]);
  expect(readFileSync(file(c, `${HISTORY_FILE}.bad`), "utf8")).toBe("{not json");
  expect(raw(c)).toHaveLength(1);
});

test("c3: mergeSamples keeps one sample per tool and time and drops what is older than 8 days", () => {
  const s = (tool: string, left: number, at: number) => ({
    tool,
    weekly_left: left,
    resets_at: null,
    at,
  });
  const merged = mergeSamples([
    [s("claude", 0.5, NOW), s("claude", 0.9, NOW - 9 * D)],
    [s("claude", 0.1, NOW), s("claude", 0.6, NOW - D), s("codex", 0.3, NOW)],
  ]);
  expect(merged.map((x) => `${x.tool}:${x.weekly_left}`)).toEqual([
    "claude:0.6",
    "claude:0.5",
    "codex:0.3",
  ]);
});
