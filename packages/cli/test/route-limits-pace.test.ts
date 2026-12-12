/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The limits report fills the pace fields: rate, signed forecast, Run shares.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Limit } from "@hitmeup/proto";
import { limits } from "../src/route-limits.ts";
import { save } from "../src/route-quota.ts";
import { record } from "../src/route-runs.ts";

const H = 3600 * 1000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const resets = (inH: number) => Math.round((NOW + inH * H) / 1000);

let config: string;
beforeEach(() => {
  config = mkdtempSync(join(tmpdir(), "limits-pace-"));
});
afterEach(() => rmSync(config, { recursive: true, force: true }));

const sample = (tool: string, hoursAgo: number, left: number, inH: number) =>
  save(config, tool, { weekly_left: left, resets_at: resets(inH), at: NOW - hoursAgo * H });

const report = (tools: string[]) =>
  limits(config, undefined, { allow: [] } as never, tools, [], NOW);

describe("pace fields of the limits report", () => {
  test("rate and forecast for a provider with samples", () => {
    sample("claude", 5, 0.6, 50);
    sample("claude", 0, 0.5, 50);
    const [l] = report(["claude"]);
    expect(l?.spend_rate).toBeCloseTo(0.02, 6);
    expect(l?.forecast).toBeCloseTo(0.5 - 0.02 * 50, 6);
  });

  test("a forecast below -1 is returned unchanged", () => {
    sample("codex", 1, 0.9, 100);
    sample("codex", 0, 0.4, 100);
    const [l] = report(["codex"]);
    expect(l?.spend_rate).toBeCloseTo(0.5, 6);
    expect(l?.forecast).toBeCloseTo(0.4 - 0.5 * 100, 6);
    expect(l?.forecast).toBeLessThan(-1);
    expect(Limit.safeParse(l).success).toBe(true);
  });

  test("a provider without enough samples has neither", () => {
    sample("claude", 0, 0.5, 50);
    const [l] = report(["claude"]);
    expect(l?.spend_rate).toBeUndefined();
    expect(l?.forecast).toBeUndefined();
    expect(Limit.safeParse(l).success).toBe(true);
  });
});

describe("Run shares of the limits report", () => {
  test("all-Runs share and build/fix share from the journal", () => {
    const at = (h: number) => NOW - h * H;
    record(config, { tool: "claude", role: "build", at: at(5) });
    record(config, { tool: "claude", role: "review", at: at(4) });
    record(config, { tool: "codex", role: "build", at: at(3) });
    record(config, { tool: "codex", role: "fix", at: at(2) });
    record(config, { tool: "codex", role: "review", at: at(1) });
    // older than 24 hours: not counted
    const out = report(["claude", "codex"]);
    expect(out[0]?.run_share).toBeCloseTo(2 / 5, 6);
    expect(out[1]?.run_share).toBeCloseTo(3 / 5, 6);
    expect(out[0]?.build_fix_share).toBeCloseTo(1 / 3, 6);
    expect(out[1]?.build_fix_share).toBeCloseTo(2 / 3, 6);
    for (const l of out) expect(Limit.safeParse(l).success).toBe(true);
  });

  test("no Runs: no shares", () => {
    const [l] = report(["claude"]);
    expect(l?.run_share).toBeUndefined();
    expect(l?.build_fix_share).toBeUndefined();
  });
});
