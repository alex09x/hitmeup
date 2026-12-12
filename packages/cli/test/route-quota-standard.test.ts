/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The standard quota/status_update: pools read by provider, and its
// precedence over the older _quota/update and _claude/rateLimit in a Run.

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerWeek } from "../src/route-quota.ts";
import { Feed } from "../src/run-activity.ts";
import { runAcp, type Session } from "../src/runner-acp.ts";

const RESET = "2026-12-03T20:30:37.000Z";
const RESET_SECS = Math.floor(Date.parse(RESET) / 1000);
const meter = (usedPercent: number, window = "P7D") => ({
  meterId: "m",
  usedPercent,
  window,
  resetsAt: RESET,
});
const pool = (poolId: string, ...meters: unknown[]) => ({ poolId, label: poolId, meters });
const payload = (...pools: unknown[]) => ({ pools });

describe("providerWeek", () => {
  test("Codex reads the codex pool when both pools are present", () => {
    const p = payload(pool("plan", meter(70)), pool("codex", meter(4)));
    const w = providerWeek(p, "codex", 5);
    expect(w?.weekly_left).toBeCloseTo(0.96);
    expect(w?.resets_at).toBe(RESET_SECS);
  });
  test("Claude reads the plan pool when both pools are present", () => {
    const p = payload(pool("codex", meter(4)), pool("plan", meter(70)));
    expect(providerWeek(p, "claude", 5)?.weekly_left).toBeCloseTo(0.3);
  });
  test("a pool of the other provider gives no figure", () => {
    expect(providerWeek(payload(pool("plan", meter(10))), "codex", 5)).toBeUndefined();
    expect(providerWeek(payload(pool("codex", meter(10))), "claude", 5)).toBeUndefined();
  });
  test("a meter whose window is not P7D gives no figure", () => {
    expect(providerWeek(payload(pool("codex", meter(10, "PT5H"))), "codex", 5)).toBeUndefined();
  });
  test("usedPercent outside 0..100 is clamped", () => {
    expect(providerWeek(payload(pool("plan", meter(130))), "claude", 5)?.weekly_left).toBe(0);
    expect(providerWeek(payload(pool("plan", meter(-20))), "claude", 5)?.weekly_left).toBe(1);
  });
});

const fixture = join(import.meta.dir, "fixtures/fixture-acp.ts");
const never = new Promise<string>(() => {});
const standard = (poolId: string, used: number) => ({
  method: "quota/status_update",
  params: { sessionId: "s1", ...payload(pool(poolId, meter(used))) },
});
const legacyQuota = (used: number) => ({
  method: "_quota/update",
  params: { sessionId: "s1", ...payload(pool("codex", meter(used))) },
});
const legacyClaude = (utilization: number) => ({
  method: "session/update",
  params: {
    sessionId: "s1",
    update: {
      sessionUpdate: "usage_update",
      used: 1,
      size: 10,
      _meta: {
        "_claude/rateLimit": {
          rateLimitType: "seven_day",
          utilization,
          resetsAt: Math.floor(Date.now() / 1000) + 3600,
        },
      },
    },
  },
});

async function run(provider: "codex" | "claude", early: unknown[], late: unknown[]) {
  const d = mkdtempSync(join(tmpdir(), "hmu-acp-quota-"));
  const s: Session = {
    cwd: d,
    prompt: "do it",
    options: {},
    feed: new Feed("acp", d),
    week: {},
    claude: {},
    provider,
    want: { model: [] },
  };
  const set: [string, string][] = [
    ["FIXTURE_ACP_NOTIFY_EARLY", JSON.stringify(early)],
    ["FIXTURE_ACP_NOTIFY", JSON.stringify(late)],
  ];
  await runAcp([process.execPath, fixture], set, s, 20_000, never);
  return s;
}

describe("quota/status_update in a Run", () => {
  test("Codex: the codex pool figure and its reset are stored", async () => {
    const s = await run("codex", [], [standard("codex", 12)]);
    expect(s.week.seen?.weekly_left).toBeCloseTo((100 - 12) / 100);
    expect(s.week.seen?.resets_at).toBe(RESET_SECS);
  });
  test("Claude: the plan pool figure and its reset are stored", async () => {
    const s = await run("claude", [], [standard("plan", 30)]);
    expect(s.week.seen?.weekly_left).toBeCloseTo(0.7);
    expect(s.week.seen?.resets_at).toBe(RESET_SECS);
  });
  test("_quota/update before a standard update does not replace it", async () => {
    const s = await run("codex", [legacyQuota(50)], [standard("codex", 12)]);
    expect(s.week.seen?.weekly_left).toBeCloseTo(0.88);
  });
  test("_quota/update after a standard update does not replace it", async () => {
    const s = await run("codex", [standard("codex", 12)], [legacyQuota(50)]);
    expect(s.week.seen?.weekly_left).toBeCloseTo(0.88);
  });
  test("_claude/rateLimit before a standard update does not replace it", async () => {
    const s = await run("claude", [legacyClaude(0.5)], [standard("plan", 30)]);
    expect(s.week.seen?.weekly_left).toBeCloseTo(0.7);
    expect(s.claude.seen).toBeUndefined();
  });
  test("_claude/rateLimit after a standard update does not replace it", async () => {
    const s = await run("claude", [standard("plan", 30)], [legacyClaude(0.5)]);
    expect(s.week.seen?.weekly_left).toBeCloseTo(0.7);
    expect(s.claude.seen).toBeUndefined();
  });
  test("a Run with only _quota/update stores the legacy figure", async () => {
    const s = await run("codex", [], [legacyQuota(50)]);
    expect(s.week.seen?.weekly_left).toBeCloseTo(0.5);
  });
  test("a Run with only _claude/rateLimit stores the legacy figure", async () => {
    const s = await run("claude", [], [legacyClaude(0.5)]);
    expect(s.claude.seen?.weekly_left).toBeCloseTo(0.5);
  });
});
