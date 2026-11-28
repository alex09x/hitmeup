/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A machine's report and its provider labels: what is taken and what is
// refused (worker.rs WorkerReport::is_valid, provider.rs tests).

import { describe, expect, test } from "bun:test";
import { label, Provider, reportToWire, signingString, WorkerReport } from "../src/index.ts";

const digest = "a".repeat(64);
const base = () => ({
  recipes: [{ role: "build", recipe: "claude-builds", family: "anthropic" }],
  templates: [{ name: "hm", checks: [["bun", "test"]], timeout_s: 3000, digest }],
  slot: 1,
  active: null,
});
const ok = (v: unknown) => WorkerReport.safeParse(v).success;

describe("provider labels", () => {
  test("bounded display text on one line", () => {
    expect(Provider.safeParse({ tool: "pi", model: "team/model-1" }).success).toBe(true);
    for (const bad of [
      "",
      " multiline",
      "two\nlines",
      "a\u{202e}b",
      "\u{34f}",
      "\u{301}",
      "\u{fe0f}",
      "\u{3164}",
      "x".repeat(81),
    ]) {
      expect(Provider.safeParse({ tool: "pi", model: bad }).success).toBe(false);
    }
    expect(Provider.safeParse({ tool: "pi", model: "m", extra: 1 }).success).toBe(false);
  });
});

describe("worker reports", () => {
  test("a catalog machine's report is taken, and a missing active means null", () => {
    const { active, ...rest } = base();
    expect(active).toBeNull();
    const r = WorkerReport.parse(rest);
    expect(r.active).toBeNull();
    expect(r.recipes[0]).toMatchObject({ tool: "", model: "", models: [] });
  });

  test("a recipe with a tool needs both labels valid", () => {
    const r = base();
    expect(ok({ ...r, recipes: [{ ...r.recipes[0], tool: "Claude Code", model: "opus" }] })).toBe(
      true,
    );
    expect(ok({ ...r, recipes: [{ ...r.recipes[0], tool: "Claude Code" }] })).toBe(false);
  });

  test("labels, counts and limits are bounded", () => {
    const r = base();
    const recipe = r.recipes[0] as Record<string, unknown>;
    const template = r.templates[0] as Record<string, unknown>;
    const bad = [
      { ...r, slot: 2 },
      { ...r, recipes: [{ ...recipe, role: "has space" }] },
      { ...r, recipes: [{ ...recipe, models: [{ name: "m", id: "a/b" }] }] },
      {
        ...r,
        recipes: [
          {
            ...recipe,
            models: [
              { name: "m", id: "m", price: { input_micros: 1_000_000_001, output_micros: 0 } },
            ],
          },
        ],
      },
      { ...r, templates: [{ ...template, checks: [[]] }] },
      { ...r, templates: [{ ...template, checks: [["a\0b"]] }] },
      { ...r, templates: [{ ...template, timeout_s: 0 }] },
      { ...r, templates: [{ ...template, digest: "xyz" }] },
      { ...r, active: "two\nlines" },
      { ...r, blocked: "b".repeat(201) },
      { ...r, running: 65 },
      { ...r, parallel: { max: 0 } },
      { ...r, parallel: { max: 4, tools: { "bad tool": 1 } } },
      { ...r, unknown: true },
    ];
    for (const v of bad) expect(ok(v)).toBe(false);
    expect(ok({ ...r, templates: [{ ...template, checks: [] }] })).toBe(true);
    // An argument is bounded in UTF-8 bytes, as Rust counts it.
    expect(ok({ ...r, templates: [{ ...template, checks: [["é".repeat(1024)]] }] })).toBe(true);
    expect(ok({ ...r, templates: [{ ...template, checks: [["é".repeat(1025)]] }] })).toBe(false);
    expect(
      ok({
        ...r,
        running: 2,
        parallel: { max: 10, tools: { claude: 10, codex: 10 } },
        blocked: "low disk",
      }),
    ).toBe(true);
  });

  test("the wire form leaves out empty recipe labels and lists, as Rust does", () => {
    const wire = reportToWire(WorkerReport.parse(base())) as { recipes: Record<string, unknown>[] };
    expect(Object.keys(wire.recipes[0] ?? {})).toEqual(["role", "recipe", "family"]);
  });

  test("labels and the signed text", () => {
    expect(label("codex-reviews")).toBe(true);
    expect(label("a/b")).toBe(false);
    expect(label("")).toBe(false);
    expect(label("x".repeat(81))).toBe(false);
    expect(signingString("s", "w", "c", "n")).toBe("hmu-worker-v1\ns\nw\nc\nn");
  });
});
