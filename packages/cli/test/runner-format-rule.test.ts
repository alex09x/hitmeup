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
import {
  CHECK_RUN_RULE,
  FORMAT_RULE,
  handoffPrompt,
  MIGRATION_RULE,
} from "../src/runner-prompt.ts";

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

test("a profile with checks tells the agent to run its format and type-check commands on the build node", () => {
  const checks = { checks: [["true"]] };
  for (const p of [build({}, checks), build({ purpose: "fix" }, checks)]) {
    expect(p).toContain(CHECK_RUN_RULE);
    expect(p).toContain("on the build node");
    expect(p).toContain(
      "the format commands and the type-check commands among the checks listed above",
    );
    expect(p.indexOf(CHECK_RUN_RULE)).toBeGreaterThan(p.indexOf("# Rules of this run"));
    expect(CHECK_RUN_RULE).not.toMatch(/biome|tsc/i);
  }
});

test("a profile without checks keeps its rule and has no such instruction", () => {
  const p = build({}, { checks: [] });
  expect(p).toContain("No Runner check follows when you stop");
  expect(p).not.toContain(CHECK_RUN_RULE);
});

test("a builder Run and a fix round say the Queue assigns the final migration number", () => {
  const checks = { checks: [["true"]] };
  for (const p of [build({}, checks), build({ purpose: "fix" }, checks), build({})]) {
    expect(p).toContain(MIGRATION_RULE);
    expect(p).toContain("The Queue assigns the final number when it lands the Ticket");
    expect(p).toContain("do not spend rounds renumbering");
    expect(p.indexOf(MIGRATION_RULE)).toBeGreaterThan(p.indexOf("# Rules of this run"));
  }
});
