/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The builder hand-off tells the agent to run the project's formatter.

import { expect, test } from "bun:test";
import { FORMAT_RULE, handoffPrompt } from "../src/runner-prompt.ts";

const base = { ticket: { name: "a#1", title: "T" }, request: { code: "r", title: "R" } };
const build = (run: unknown, profile?: unknown) =>
  handoffPrompt("shop/builder", { ...base, run, profile }, "/r/report.md");

test("a builder Run and a fix round both carry the formatter instruction", () => {
  const checks = { checks: [["true"]] };
  for (const p of [build({}, checks), build({ purpose: "fix" }, checks), build({})]) {
    expect(p).toContain(FORMAT_RULE);
    expect(p).toContain("run the formatter that the repository's instructions name");
    expect(p.indexOf(FORMAT_RULE)).toBeGreaterThan(p.indexOf("# Rules of this run"));
  }
});
