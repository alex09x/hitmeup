/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The install's tool hints in builder and reviewer prompts, and the generic
// wording of the two prompt files.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { TOOL_HINTS_HEADING } from "../src/runner-hints.ts";
import { handoffPrompt } from "../src/runner-prompt.ts";
import { reviewPrompt } from "../src/runner-review.ts";

const base = { ticket: { name: "a#1", title: "T" }, request: { code: "r", title: "R" }, run: {} };
const HINTS = "Navigate with the shared index; build in /srv/a.";
const build = (h: unknown) => handoffPrompt("shop/builder", h, "/r/report.md");
const review = (h: unknown) => reviewPrompt(h, "/r/verdict.json", "a".repeat(40), ["c1"], "");

test("a builder prompt carries the hints under the fixed heading", () => {
  const p = build({ ...base, agent_tool_hints: HINTS });
  expect(p).toContain(`${TOOL_HINTS_HEADING}\n${HINTS}\n`);
  // The rules of the run still come last.
  expect(p.indexOf(TOOL_HINTS_HEADING)).toBeLessThan(p.indexOf("# Rules of this run"));
});

test("a reviewer prompt carries the hints under the fixed heading", () => {
  expect(review({ ...base, agent_tool_hints: HINTS })).toContain(
    `${TOOL_HINTS_HEADING}\n${HINTS}\n`,
  );
});

test("an empty, blank or missing value adds no heading", () => {
  for (const v of [undefined, "", "  \n ", 5]) {
    const h = v === undefined ? base : { ...base, agent_tool_hints: v };
    expect(build(h)).not.toContain(TOOL_HINTS_HEADING);
    expect(review(h)).not.toContain(TOOL_HINTS_HEADING);
  }
});

test("the prompt sources name no code tool and no language-specific command", () => {
  for (const f of ["runner-prompt.ts", "runner-review.ts"]) {
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    expect(src).not.toMatch(/prod-code|clippy|cargo|fmt --check|for Rust/);
  }
});
