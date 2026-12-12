/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's own read of the Claude week (worker-limits-poll.ts): only while
// the stored week is known and held, at most every five minutes, beside the
// Codex read and never delaying it, and a read that lifts the week lets the
// choice take the agent again.

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commandDigest } from "@hitmeup/proto";
import { chooseRun } from "../src/route-catalog.ts";
import { addLimits } from "../src/route-limits.ts";
import { readAt, save, stored } from "../src/route-quota.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { LIMITS_EVERY_MS, pollLimits } from "../src/worker-limits-poll.ts";
import { Policy, report } from "../src/worker-policy.ts";
import { catalogAgent, machineOf, program, tmp } from "./runner-limits-support.ts";

const NOW = Date.now();
const RESET = Math.floor(NOW / 1000) + 3 * 86400;
const nothing = () => undefined;
const ticket = { run: { purpose: "build" }, ticket: { title: "Fix it", text: "the bug" } };

/** A `claude` that counts its starts in `count` and reports `used` of the week. */
function claude(count: string, used: number): string {
  const line = JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: { unifiedWindows: { seven_day: { utilization: used, resetsAt: RESET } } },
  });
  return program("claude", `cat >/dev/null\necho x >> '${count}'\necho '${line}'`);
}

const starts = (count: string) =>
  existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean).length : 0;

/** A machine with one Claude agent (floor 20 %) whose program is the fake. */
function machine(used: number) {
  const count = join(tmp(), "count");
  const a = catalogAgent("claude", "anthropic", [claude(count, used)]);
  return { ...machineOf(a), count, a };
}

const week = (config: string, left: number, at = NOW, resets: number | null = RESET) =>
  save(config, "claude", { weekly_left: left, resets_at: resets, at });

async function poll(m: ReturnType<typeof machine>, lanes: Lanes, now: number) {
  pollLimits(m.config, nothing, m.c, m.p, lanes, now, undefined, []);
  await lanes.settleAll();
}

const paused = (m: ReturnType<typeof machine>) => {
  const r = report(m.p);
  addLimits(r, m.config, m.c, m.p, Date.now());
  return (r.limits as { tool: string; paused?: boolean }[]).find((l) => l.tool === "claude")
    ?.paused;
};

test("a held week of 4 % is read again: the new figure is stored and the role is no longer paused", async () => {
  const m = machine(0);
  week(m.config, 0.04);
  expect(paused(m)).toBe(true);
  await poll(m, new Lanes(), NOW + 1000);
  expect(starts(m.count)).toBe(1);
  expect(stored(m.config, "claude", Date.now())?.weekly_left).toBe(1);
  expect(paused(m)).toBeUndefined();
});

test("a Claude agent held at 4 % is chosen again once the store holds 100 %", async () => {
  const m = machine(0);
  week(m.config, 0.04);
  const refused = await chooseRun(m.config, m.c, "build", ticket, nothing, Date.now()).catch(
    (e) => e,
  );
  expect(refused).toBeInstanceOf(Error);
  await poll(m, new Lanes(), NOW + 1000);
  const ch = await chooseRun(m.config, m.c, "build", ticket, nothing, Date.now());
  ch.release?.();
  expect(ch.agent).toBe("claude");
});

test("no probe starts over the threshold, with an unknown week, a passed reset, or no Claude agent", async () => {
  const over = machine(0);
  week(over.config, 0.5);
  await poll(over, new Lanes(), NOW + 1000);
  expect(starts(over.count)).toBe(0);
  const edge = machine(0);
  week(edge.config, 0.2);
  await poll(edge, new Lanes(), NOW + 1000);
  expect(starts(edge.count)).toBe(0);
  const unknown = machine(0);
  await poll(unknown, new Lanes(), NOW + 1000);
  expect(starts(unknown.count)).toBe(0);
  const gone = machine(0);
  week(gone.config, 0.04, NOW - 10_000, Math.floor(NOW / 1000) - 60);
  await poll(gone, new Lanes(), NOW + 1000);
  expect(starts(gone.count)).toBe(0);
  // No Claude agent or recipe at all: a stored week alone starts nothing.
  const none = machine(0);
  week(none.config, 0.04);
  const lanes = new Lanes();
  pollLimits(none.config, nothing, undefined, Policy.parse({}), lanes, NOW + 1000, undefined, []);
  expect(lanes.busy.size).toBe(0);
  expect(lanes.claudeRead).toBeUndefined();
  expect(starts(none.count)).toBe(0);
  // The skipped passes left no timestamp.
  const l2 = new Lanes();
  await poll(over, l2, NOW + 1000);
  expect(l2.claudeRead).toBeUndefined();
});

test("while the week stays held the probe runs once per five minutes; a failed probe keeps the figure", async () => {
  const m = machine(0.97);
  week(m.config, 0.04);
  const lanes = new Lanes();
  await poll(m, lanes, NOW + 1000);
  expect(starts(m.count)).toBe(1);
  // 3 % left is still held.
  expect(stored(m.config, "claude", Date.now())?.weekly_left).toBeCloseTo(0.03, 5);
  await poll(m, lanes, NOW + 1000 + LIMITS_EVERY_MS - 1);
  expect(starts(m.count)).toBe(1);
  await poll(m, lanes, NOW + 1000 + LIMITS_EVERY_MS);
  expect(starts(m.count)).toBe(2);
  // A program that fails: the stored figure and its time stay.
  const bad = machine(0);
  const failing = catalogAgent("claude", "anthropic", [
    program("claude", "cat >/dev/null\nexit 1"),
  ]);
  const f = machineOf(failing);
  week(f.config, 0.04);
  const before = readAt(f.config, "claude");
  const fl = new Lanes();
  // The bare `claude` of the PATH is the last program tried: keep it out of the test.
  const path = process.env.PATH;
  process.env.PATH = tmp();
  try {
    pollLimits(f.config, nothing, f.c, f.p, fl, NOW + 1000, undefined, []);
    await fl.settleAll();
  } finally {
    process.env.PATH = path;
  }
  expect(readAt(f.config, "claude")).toBe(before as number);
  expect(stored(f.config, "claude", Date.now())?.weekly_left).toBe(0.04);
  expect(fl.claudeRead).toBe(NOW + 1000);
  expect(starts(bad.count)).toBe(0);
});

test("the Claude and Codex reads are independent lanes with their own times", async () => {
  const m = machine(0);
  week(m.config, 0.04);
  // A Codex read already running does not hold the Claude read.
  const lanes = new Lanes();
  let release: () => void = () => {};
  lanes.spawn("limits\0", undefined, () => {
    return new Promise<void>((r) => {
      release = r;
    });
  });
  lanes.limitsRead = NOW;
  pollLimits(m.config, nothing, m.c, m.p, lanes, NOW + 1000, undefined, []);
  expect(lanes.busy.has("limits-claude\0")).toBe(true);
  expect(lanes.claudeRead).toBe(NOW + 1000);
  expect(lanes.limitsRead).toBe(NOW);
  release();
  await lanes.settleAll();
  expect(starts(m.count)).toBe(1);
  // A Claude read still running does not hold the Codex read, which fails alone.
  const both = machine(0);
  const codex = catalogAgent("codex", "openai", [program("codex", "exit 1")]);
  both.c.catalog.agents.push(codex);
  both.p.trust.agents[codex.name] = commandDigest(codex.command, codex.name);
  week(both.config, 0.04);
  // The PATH's own `codex` is the last one tried: keep it out of the test.
  const path = process.env.PATH;
  process.env.PATH = tmp();
  const l2 = new Lanes();
  let free: () => void = () => {};
  l2.spawn("limits-claude\0", undefined, () => {
    return new Promise<void>((r) => {
      free = r;
    });
  });
  l2.claudeRead = NOW;
  pollLimits(both.config, nothing, both.c, both.p, l2, NOW + 2000, undefined, []);
  expect(l2.claudeRead).toBe(NOW);
  expect(l2.limitsRead).toBe(NOW + 2000);
  expect(l2.busy.has("limits\0")).toBe(true);
  try {
    await Bun.sleep(500);
    expect(l2.busy.has("limits\0")).toBe(false);
    expect(l2.busy.has("limits-claude\0")).toBe(true);
    free();
    await l2.settleAll();
    // The failed Codex read leaves the Claude read due at its own time.
    pollLimits(both.config, nothing, both.c, both.p, l2, NOW + LIMITS_EVERY_MS + 1, undefined, []);
    await l2.settleAll();
  } finally {
    process.env.PATH = path;
  }
  expect(starts(both.count)).toBe(1);
  expect(l2.claudeRead).toBe(NOW + LIMITS_EVERY_MS + 1);
});
