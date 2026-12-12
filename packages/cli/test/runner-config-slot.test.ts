/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A catalog slot policy has no `command`: loadSlotConfig reads it anywhere,
// loadRunnerConfig outside a worker role scope still wants a command.

import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRunnerConfig, loadSlotConfig } from "../src/runner-config.ts";

const policy = () => {
  const file = join(mkdtempSync(join(tmpdir(), "hmu-slot-")), "build.json");
  writeFileSync(
    file,
    JSON.stringify({ agent_id: "S1", prompt: "arg", git_env: ["PATH"], timeout_s: 60, repos: {} }),
  );
  return file;
};

test("loadSlotConfig reads a policy without a command", () => {
  const c = loadSlotConfig(policy(), "S1");
  expect([c.agent_id, c.command, c.timeout_s]).toEqual(["S1", [], 60]);
});

test("loadRunnerConfig outside a worker scope refuses the same file", () => {
  expect(() => loadRunnerConfig(policy(), "S1")).toThrow(
    "`command` names the agent program to run",
  );
});

test("loadSlotConfig keeps the other checks", () => {
  expect(() => loadSlotConfig(policy(), "S2")).toThrow("not this one");
  expect(() => loadSlotConfig("/nonexistent/x.json", "S1")).toThrow("no runner policy at");
});
