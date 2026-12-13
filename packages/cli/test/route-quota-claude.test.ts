/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Claude week probe (route-quota-claude.ts), its program order
// (worker-limits-claude.ts) and rereadClaude (route-limits.ts), with fake
// `claude` scripts.

import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { rereadClaude } from "../src/route-limits.ts";
import { readAt, save, stored } from "../src/route-quota.ts";
import { claudeProbe } from "../src/route-quota-claude.ts";
import type { Cached } from "../src/worker-catalog.ts";
import { programs } from "../src/worker-limits-claude.ts";
import { Policy } from "../src/worker-policy.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-claude-probe-"));

const EVENT = (used: number, resets: number) =>
  JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: { unifiedWindows: { seven_day: { utilization: used, resetsAt: resets } } },
  });

/** A fake `claude` in `dir` running `body` (sh); the path. */
function fake(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\ncat >/dev/null &\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const NOW = 1_800_000_000_000;
const RESET = Math.floor(NOW / 1000) + 3 * 86400;

test("the probe returns the week of a rate_limit_event", async () => {
  const d = tmp();
  const p = fake(
    d,
    "claude",
    `echo '${EVENT(0.25, RESET)}'\necho '{"type":"result","result":"ok"}'`,
  );
  expect(await claudeProbe(p, NOW, 5000)).toEqual({ weekly_left: 0.75, resets_at: RESET, at: NOW });
});

test("the probe gives nothing without an event, on a hang or on a failure, and leaves no child", async () => {
  const d = tmp();
  const none = fake(d, "none", `echo '{"type":"result","result":"ok"}'`);
  const failing = fake(d, "failing", `echo '${EVENT(0.25, RESET)}'\nexit 3`);
  expect(await claudeProbe(none, NOW, 5000)).toBeUndefined();
  // The event came, but the program failed: nothing is trusted.
  expect(await claudeProbe(join(d, "missing"), NOW, 5000)).toBeUndefined();
  // A fake that exits non-zero after an event still gives the event at once (it was seen).
  expect((await claudeProbe(failing, NOW, 5000))?.weekly_left).toBe(0.75);
  const pidFile = join(d, "pid");
  const hang = fake(d, "hang", `echo $$ > ${pidFile}\nsleep 30\nsleep 30`);
  const t0 = Date.now();
  expect(await claudeProbe(hang, NOW, 300)).toBeUndefined();
  expect(Date.now() - t0).toBeLessThan(3000);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  await Bun.sleep(100);
  expect(alive(pid)).toBe(false);
});

test("a non-zero exit with no event gives nothing", async () => {
  const d = tmp();
  const p = fake(d, "claude", "exit 1");
  expect(await claudeProbe(p, NOW, 5000)).toBeUndefined();
});

test("rereadClaude stores the first answer, skips a failing program, and keeps the figure when none answers", async () => {
  const d = tmp();
  const bad = fake(d, "bad", "exit 1");
  const one = fake(d, "one", `echo '${EVENT(0.5, RESET)}'`);
  const two = fake(d, "two", `echo '${EVENT(0.1, RESET)}'`);
  const v = () => undefined;
  expect(await rereadClaude(d, v, [bad, one, two])).toBe(true);
  expect(stored(d, "claude", Date.now())?.weekly_left).toBe(0.5);
  // The stored figure and its time stay when no program answers.
  const before = readAt(d, "claude");
  expect(before).toBeDefined();
  expect(await rereadClaude(d, v, [bad, join(d, "missing")])).toBe(false);
  expect(readAt(d, "claude")).toBe(before as number);
  expect(stored(d, "claude", Date.now())?.weekly_left).toBe(0.5);
  save(d, "codex", { weekly_left: 0.9, resets_at: null, at: Date.now() });
  expect(await rereadClaude(d, v, [])).toBe(false);
});

const agent = (name: string, program: string): Agent => ({
  name,
  command: { program, args: [] },
  protocol: "acp",
  family: "anthropic",
  description: name,
  enabled: true,
  position: 0,
  models: [{ id: "m", enabled: true, description: "", aliases: [], gone: false }],
  efforts: ["low"],
  fallback_model: "m",
  weekly_threshold: 0.05,
});

test("the programs: catalog agent and recipe claude first, then bare claude, no repeats", () => {
  const own = agent("claude-own", "/agent/bin/claude");
  const dup = agent("claude-dup", "/agent/bin/claude");
  const off = { ...agent("claude-off", "/off/claude"), enabled: false };
  const adapter = agent("claude-acp", "claude-agent-acp");
  const c: Cached = {
    rev: 1,
    catalog: {
      agents: [own, dup, off, adapter],
      concurrency: { total: 4, per_agent: {} },
      effort_descriptions: {},
    },
    awaiting: [],
    revs: {},
    unconnected: {},
  };
  const p = Policy.parse({
    recipes: { build: { tool: "/recipe/claude", family: "a", source: "", address: "" } },
  });
  for (const a of [own, dup, off, adapter])
    p.trust.agents[a.name] = commandDigest(a.command, a.name);
  expect(programs(c, p)).toEqual(["/agent/bin/claude", "/recipe/claude", "claude"]);
  expect(programs(undefined, Policy.parse({}))).toEqual(["claude"]);
});
