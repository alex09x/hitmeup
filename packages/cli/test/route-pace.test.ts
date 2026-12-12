/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The pace: rate, signed forecast and correction.

import { describe, expect, test } from "bun:test";
import { correction, paceOf } from "../src/route-pace.ts";
import type { Sample } from "../src/route-quota.ts";

const H = 3600 * 1000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const s = (tool: string, hoursAgo: number, left: number, resetsInH: number | null): Sample => ({
  tool,
  weekly_left: left,
  resets_at: resetsInH === null ? null : Math.round((NOW + resetsInH * H) / 1000),
  at: NOW - hoursAgo * H,
});
// Almost nothing spent over 3 hours: a real pace, a tiny rate.
const flat = (tool: string, left: number, resetsInH: number) => [
  s(tool, 3, left + 0.003, resetsInH),
  s(tool, 0, left, resetsInH),
];

describe("correction", () => {
  test("c1: nothing spent: both get a bonus, the nearer reset more", () => {
    const claude = correction(paceOf(flat("claude", 0.2, 5), NOW, 6), 0.3);
    const codex = correction(paceOf(flat("codex", 0.8, 144), NOW, 6), 0.3);
    expect(claude).toBeGreaterThan(0);
    expect(codex).toBeGreaterThan(0);
    expect(claude).toBeGreaterThan(codex);
  });
  test("c2: the one empty earlier is penalised more, same forecast too", () => {
    const a = paceOf([s("a", 10, 0.3, 10), s("a", 0, 0.1, 10)], NOW, 6);
    const b = paceOf([s("b", 1, 1.0, 10), s("b", 0, 0.9, 10)], NOW, 6);
    expect(a?.hours_to_empty).toBeCloseTo(5);
    expect(b?.hours_to_empty).toBeCloseTo(9);
    expect(correction(a, 0.3)).toBeLessThan(correction(b, 0.3));
    expect(correction(b, 0.3)).toBeLessThan(0);
    // the same forecast, different time to empty
    const x = {
      rate: 0.02,
      hours_to_reset: 10,
      hours_to_empty: 5,
      forecast: -0.1,
      weekly_left: 0.1,
    };
    const y = {
      rate: 0.1,
      hours_to_reset: 10,
      hours_to_empty: 9,
      forecast: -0.1,
      weekly_left: 0.9,
    };
    expect(correction(x, 0.3)).toBeLessThan(correction(y, 0.3));
    const z = {
      rate: 1,
      hours_to_reset: 10,
      hours_to_empty: 8.5,
      forecast: -0.1,
      weekly_left: 0.001,
    };
    expect(correction(z, 0.3)).toBeLessThan(correction(y, 0.3));
  });
  test("empty now is a finite penalty; weight scales", () => {
    const p = { rate: 0.1, hours_to_reset: 10, hours_to_empty: 0, forecast: -1, weekly_left: 0 };
    expect(correction(p, 0.3)).toBeCloseTo(-0.3);
    expect(correction(p, 0)).toBeCloseTo(0);
  });
  test("no pace and zero forecast give 0", () => {
    expect(correction(undefined, 0.3)).toBe(0);
    const p = { rate: 0.1, hours_to_reset: 10, hours_to_empty: 10, forecast: 0, weekly_left: 1 };
    expect(correction(p, 0.3)).toBe(0);
  });
});

describe("paceOf", () => {
  test("c3: the forecast is not clamped", () => {
    const p = paceOf([s("c", 10, 0.7, 100), s("c", 0, 0.5, 100)], NOW, 6);
    expect(p?.rate).toBeCloseTo(0.02);
    expect(p?.forecast).toBeCloseTo(-1.5);
    const c = correction(p, 0.3);
    expect(Number.isFinite(c)).toBe(true);
    expect(c).toBeLessThan(0);
  });
  test("c4: the rate is from the latest sample at or before the window start", () => {
    const p = paceOf([s("c", 20, 0.9, 100), s("c", 5.5, 0.5, 100), s("c", 0, 0.45, 100)], NOW, 6);
    expect(p?.rate).toBeCloseTo((0.9 - 0.45) / 20);
  });
  test("c5: no sample before the window: from the oldest of the week", () => {
    const p = paceOf([s("c", 5.5, 0.5, 100), s("c", 3, 0.45, 100), s("c", 0, 0.4, 100)], NOW, 6);
    expect(p?.rate).toBeCloseTo(0.1 / 5.5);
  });
  test("c5: a sample from before the week began is never used", () => {
    // the week began 168 h before the reset, 68 h ago
    const p = paceOf([s("c", 80, 0.1, 100), s("c", 10, 0.9, 100), s("c", 0, 0.8, 100)], NOW, 6);
    expect(p?.rate).toBeCloseTo(0.1 / 10);
  });
  test("a rise (new week) counts as rate 0", () => {
    const p = paceOf([s("c", 10, 0.5, 100), s("c", 0, 0.6, 100)], NOW, 6);
    expect(p?.rate).toBe(0);
    expect(p?.hours_to_empty).toBeUndefined();
  });
  test("a reset already past still gives a signed pace and a finite correction", () => {
    const p = paceOf([s("c", 10, 0.5, -1), s("c", 0, 0.3, -1)], NOW, 6);
    expect(p?.hours_to_reset).toBeCloseTo(-1);
    expect(Number.isFinite(correction(p, 0.3))).toBe(true);
  });
  test("c1: two samples one second apart give no pace and correction 0", () => {
    const two = [s("c", 0, 0.5, 100), { ...s("c", 0, 0.4, 100), at: NOW - 1000 }];
    expect(paceOf(two, NOW, 6)).toBeUndefined();
    expect(paceOf(two, NOW, 6, 0.1)).toBeUndefined();
    expect(correction(paceOf(two, NOW, 6), 0.3)).toBe(0);
  });
  test("a span without a change gives no pace", () => {
    expect(paceOf([s("c", 5, 0.5, 100), s("c", 0, 0.5, 100)], NOW, 6)).toBeUndefined();
  });
  test("a span under min_span_hours gives no pace; a value under the floor does not lower it", () => {
    const half = [s("c", 0.5, 0.5, 100), s("c", 0, 0.4, 100)];
    expect(paceOf(half, NOW, 6, 1)).toBeUndefined();
    expect(paceOf(half, NOW, 6, 0.5)?.rate).toBeCloseTo(0.2);
    const secs = [{ ...s("c", 0, 0.5, 100), at: NOW - 5000 }, s("c", 0, 0.4, 100)];
    expect(paceOf(secs, NOW, 6, 0.0001)).toBeUndefined();
  });
  test("c2: 2 hours, 0.44 to 0.36, reset days away: negative correction", () => {
    const p = paceOf([s("c", 2, 0.44, 72), s("c", 0, 0.36, 72)], NOW, 6);
    expect(p?.rate).toBeCloseTo(0.04);
    expect(correction(p, 0.3)).toBeLessThan(0);
  });
  test("c6: fewer than two samples, resets_at null, no time: no pace", () => {
    expect(paceOf([s("c", 0, 0.5, 100)], NOW, 6)).toBeUndefined();
    expect(paceOf([s("c", 10, 0.6, null), s("c", 0, 0.5, null)], NOW, 6)).toBeUndefined();
    expect(paceOf([s("c", 0, 0.6, 100), s("c", 0, 0.5, 100)], NOW, 6)).toBeUndefined();
    expect(paceOf([], NOW, 6)).toBeUndefined();
    // two samples, one of them from an older week
    expect(paceOf([s("c", 80, 0.1, 100), s("c", 0, 0.5, 100)], NOW, 6)).toBeUndefined();
  });
});
