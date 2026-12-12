/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The run journal.

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { record, share } from "../src/route-runs.ts";

const H = 3600 * 1000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const dir = () => mkdtempSync(join(tmpdir(), "runs-"));

test("c9: shares of all Runs and of build and fix Runs", () => {
  const c = dir();
  record(c, { tool: "claude", role: "build", at: NOW - 3 * H });
  record(c, { tool: "codex", role: "fix", at: NOW - 2 * H });
  record(c, { tool: "claude", role: "review", at: NOW - H });
  record(c, { tool: "claude", role: "review", at: NOW - H });
  const s = share(c, NOW);
  expect(s.all).toEqual({ claude: 0.75, codex: 0.25 });
  expect(s.build_fix).toEqual({ claude: 0.5, codex: 0.5 });
});

test("c9: a record older than 24 hours is not counted and is dropped", () => {
  const c = dir();
  record(c, { tool: "claude", role: "build", at: NOW - 30 * H });
  record(c, { tool: "codex", role: "build", at: NOW - 25 * H });
  expect(share(c, NOW).all).toEqual({});
  record(c, { tool: "codex", role: "plan", at: NOW });
  expect(share(c, NOW - 26 * H).all).toEqual({});
  expect(share(c, NOW).all).toEqual({ codex: 1 });
  expect(share(c, NOW).build_fix).toEqual({});
});

test("one line per Run", () => {
  const c = dir();
  record(c, { tool: "claude", role: "build", at: NOW });
  record(c, { tool: "codex", role: "fix", at: NOW });
  const text = readFileSync(join(c, "worker", "runs.jsonl"), "utf8");
  expect(text.trim().split("\n").length).toBe(2);
});
