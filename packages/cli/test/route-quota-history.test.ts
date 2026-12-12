/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The sample history that save() keeps next to limits.json, and the pace settings.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPace, loadRouting } from "../src/route-config.ts";
import { paceOf } from "../src/route-pace.ts";
import { history, save, stored } from "../src/route-quota.ts";

const D = 24 * 3600 * 1000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const dir = () => mkdtempSync(join(tmpdir(), "hist-"));
const week = (left: number, at: number) => ({
  weekly_left: left,
  resets_at: NOW / 1000 + 86400,
  at,
});

test("c7: save appends samples, oldest first, per provider", () => {
  const c = dir();
  save(c, "claude", week(0.5, NOW - 2000));
  save(c, "codex", week(0.9, NOW - 1500));
  save(c, "claude", week(0.4, NOW));
  expect(history(c, "claude").map((s) => s.weekly_left)).toEqual([0.5, 0.4]);
  expect(history(c, "codex")).toEqual([{ tool: "codex", ...week(0.9, NOW - 1500) }]);
});

test("c7: samples older than 8 days are removed on save", () => {
  const c = dir();
  save(c, "claude", week(0.9, NOW - 9 * D));
  save(c, "claude", week(0.8, NOW - 7 * D));
  save(c, "claude", week(0.7, NOW));
  expect(history(c, "claude").map((s) => s.weekly_left)).toEqual([0.8, 0.7]);
});

test("c7: an older reading adds nothing and does not replace the newer one", () => {
  const c = dir();
  save(c, "claude", week(0.5, NOW));
  save(c, "claude", week(0.9, NOW - 1000));
  expect(history(c, "claude").map((s) => s.weekly_left)).toEqual([0.5]);
  expect(stored(c, "claude", NOW)?.weekly_left).toBe(0.5);
});

const routing = (body: unknown) => {
  const c = dir();
  mkdirSync(join(c, "worker"), { recursive: true });
  writeFileSync(join(c, "worker", "routing.json"), JSON.stringify(body));
  return c;
};

test("c8: pace defaults, with or without a routing file", () => {
  expect(loadPace(dir())).toEqual({ weight: 0.3, window_hours: 6, min_span_hours: 1 });
  expect(loadPace(routing({}))).toEqual({ weight: 0.3, window_hours: 6, min_span_hours: 1 });
  expect(loadPace(routing({ pace: { weight: 0.5 } }))).toEqual({
    weight: 0.5,
    window_hours: 6,
    min_span_hours: 1,
  });
  expect(loadPace(routing({ pace: { weight: 0, window_hours: 168 } }))).toEqual({
    weight: 0,
    window_hours: 168,
    min_span_hours: 1,
  });
});

test("c4: min_span_hours defaults to 1, takes 0.1 and 168, rejects 0 and 169", () => {
  expect(loadPace(dir()).min_span_hours).toBe(1);
  expect(loadPace(routing({ pace: { min_span_hours: 0.1 } })).min_span_hours).toBe(0.1);
  expect(loadPace(routing({ pace: { min_span_hours: 168 } })).min_span_hours).toBe(168);
  for (const v of [0, 169]) {
    const c = routing({ pace: { min_span_hours: v } });
    expect(() => loadRouting(c)).toThrow(join(c, "worker", "routing.json"));
  }
  // a value below the floor given straight to paceOf still gives no pace for seconds
  const at = NOW - 1000;
  const two = [
    { tool: "t", weekly_left: 0.5, resets_at: NOW / 1000 + 86400, at },
    { tool: "t", weekly_left: 0.4, resets_at: NOW / 1000 + 86400, at: NOW },
  ];
  expect(paceOf(two, NOW, 6, 0.001)).toBeUndefined();
});

test("c8: a bad pace value is rejected with the file path", () => {
  for (const pace of [
    { weight: 2 },
    { weight: -0.1 },
    { window_hours: 0.5 },
    { window_hours: 169 },
    { weight: "x" },
  ]) {
    const c = routing({ pace });
    expect(() => loadRouting(c)).toThrow(join(c, "worker", "routing.json"));
  }
});
