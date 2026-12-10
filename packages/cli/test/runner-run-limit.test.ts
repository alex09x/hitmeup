/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The run time limit of a Run: the role's effective setting from the hand-off,
// cut by the role file's `timeout_s` only when the machine's owner set one.

import { expect, test } from "bun:test";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { FALLBACK_RUN_LIMIT_S, runLimitMs } from "../src/runner-limit.ts";

const handoff = (run_limit_s?: number) => ({ run: { purpose: "build" }, run_limit_s });

test("with no local cap the role's setting alone decides, whatever its size", () => {
  expect(runLimitMs({}, handoff(7_200))).toBe(7_200_000);
  expect(runLimitMs({}, handoff(90))).toBe(90_000);
});

test("each role gets its own setting from its hand-off", () => {
  const limits = { planner: 600, builder: 3_000, reviewer: 900 };
  for (const [role, s] of Object.entries(limits)) {
    expect(runLimitMs({}, { role, run_limit_s: s })).toBe(s * 1000);
  }
});

test("an explicit local cap only shortens the setting", () => {
  expect(runLimitMs({ timeout_s: 1_000 }, handoff(3_600))).toBe(1_000_000);
  expect(runLimitMs({ timeout_s: 5_000 }, handoff(3_600))).toBe(3_600_000);
});

test("a hand-off without a limit uses the cap, else the fallback", () => {
  expect(runLimitMs({ timeout_s: 1_200 }, handoff())).toBe(1_200_000);
  expect(runLimitMs({}, handoff())).toBe(FALLBACK_RUN_LIMIT_S * 1000);
  expect(runLimitMs({}, null)).toBe(FALLBACK_RUN_LIMIT_S * 1000);
});

test("a role file without timeout_s sets no cap; one with it keeps it as a cap", () => {
  const text = (extra: object) => JSON.stringify({ agent_id: "a1", command: ["x"], ...extra });
  const none = parseRunnerConfig("f.json", text({}), "a1", true);
  expect(none.timeout_s).toBeUndefined();
  expect(runLimitMs(none, handoff(3_600))).toBe(3_600_000);
  const capped = parseRunnerConfig("f.json", text({ timeout_s: 600 }), "a1", true);
  expect(runLimitMs(capped, handoff(3_600))).toBe(600_000);
});
