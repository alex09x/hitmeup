/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Claude ACP adapter under a custom agent name behind an approved wrapper:
// its week is written and read under one key, and the agent's own fresh
// threshold refuses it below and lets it through above. The plain claude
// agent is unchanged.

import { expect, test } from "bun:test";
import { limitKey } from "../src/limit-key.ts";
import { RefusedError } from "../src/route.ts";
import { chooseRun } from "../src/route-catalog.ts";
import { addLimits } from "../src/route-limits.ts";
import { stored } from "../src/route-quota.ts";
import { report } from "../src/worker-policy.ts";
import { adapter, catalogAgent, machineOf, runManaged } from "./runner-limits-support.ts";

const ticket = { run: { purpose: "build" }, ticket: { title: "Fix it", text: "the bug" } };
const nothing = () => undefined;

async function chosen(config: string, c: ReturnType<typeof machineOf>["c"]) {
  const ch = await chooseRun(config, c, "build", ticket, nothing, Date.now());
  ch.release?.();
  return ch;
}

test("a custom-named adapter keeps one key for write and read, and its threshold applies", async () => {
  const wrap = adapter("wrap", 0.9);
  const a = catalogAgent("work-claude", "claude", [wrap]);
  expect(limitKey(a).key).toBe("claude");
  const { config, c, p } = machineOf(a);
  await runManaged(config, a, [wrap], "acp");
  expect(stored(config, "claude", Date.now())?.weekly_left).toBeCloseTo(0.1, 5);
  expect(stored(config, "work-claude", Date.now())).toBeUndefined();
  // 10 % left is under its floor of 20 %: refused, and the report shows the same week.
  const err = await chosen(config, c).catch((e) => e);
  expect(err).toBeInstanceOf(RefusedError);
  expect((err as RefusedError).refused.kept).toMatch(
    /^the work-claude weekly limit has 10 % left until .*, under the floor of 20 %$/,
  );
  const r = report(p);
  addLimits(r, config, c, p, Date.now());
  expect(r.limits).toMatchObject([{ tool: "claude", threshold: 0.2, paused: true }]);
  // A newer week with 60 % left is above the floor: the agent is chosen.
  await runManaged(config, a, [adapter("wrap", 0.4)], "acp");
  expect(stored(config, "claude", Date.now())?.weekly_left).toBeCloseTo(0.6, 5);
  expect((await chosen(config, c)).agent).toBe("work-claude");
});

test("a plain claude agent keeps the key claude and its threshold", async () => {
  const path = adapter("claude-agent-acp", 0.85);
  const a = catalogAgent("claude", "anthropic", [path]);
  expect(limitKey(a).key).toBe("claude");
  const { config, c } = machineOf(a);
  await runManaged(config, a, [path], "acp");
  expect(stored(config, "claude", Date.now())?.weekly_left).toBeCloseTo(0.15, 5);
  expect(await chosen(config, c).catch((e) => e)).toBeInstanceOf(RefusedError);
  await runManaged(config, a, [adapter("claude-agent-acp", 0.5)], "acp");
  expect((await chosen(config, c)).agent).toBe("claude");
});
