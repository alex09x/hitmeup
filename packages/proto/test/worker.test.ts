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

describe("the roles a machine reports as unavailable", () => {
  const report = (unavailable?: unknown) =>
    WorkerReport.safeParse({
      recipes: [],
      templates: [],
      slot: 1,
      active: null,
      ...(unavailable === undefined ? {} : { unavailable }),
    });
  const entry = { project_id: "shop", repo: "web", role: "build", why: "not a git repository" };

  test("a list round-trips through the wire form; a report without it still reads", () => {
    const r = report([entry]);
    expect(r.success).toBe(true);
    const wire = reportToWire(r.data as WorkerReport) as { unavailable: unknown[] };
    expect(wire.unavailable).toEqual([entry]);
    expect(WorkerReport.parse(wire)).toEqual(r.data as WorkerReport);
    const none = report();
    expect(none.success).toBe(true);
    expect((reportToWire(none.data as WorkerReport) as Record<string, unknown>).unavailable).toBe(
      undefined,
    );
  });

  test("an over-long or multi-line reason, a bad label and an unknown field are refused", () => {
    expect(report([{ ...entry, why: "x".repeat(300) }]).success).toBe(true);
    expect(report([{ ...entry, why: "x".repeat(301) }]).success).toBe(false);
    expect(report([{ ...entry, why: "a\nb" }]).success).toBe(false);
    expect(report([{ ...entry, role: "a b" }]).success).toBe(false);
    expect(report([{ ...entry, extra: 1 }]).success).toBe(false);
  });
});

describe("the budgets of API agents in a machine report", () => {
  const report = (budgets: unknown) =>
    WorkerReport.safeParse({
      recipes: [],
      templates: [],
      slot: 1,
      active: null,
      budgets,
    }).success;
  const budget = (): Record<string, unknown> => ({
    agent: "api-a",
    budget_usd: 200,
    spent_usd: 14,
    estimated_usd: 2,
    left_usd: 186,
    spend_rate_usd_per_hour: 1.5,
    expires_at: 1_796_000_000,
    forecast: -3.5,
    off: "the credit is exhausted",
  });

  test("a budget is accepted, and an older report without the field still reads", () => {
    expect(report([budget()])).toBe(true);
    expect(report(undefined)).toBe(true);
    const r = WorkerReport.parse({ recipes: [], templates: [], slot: 1, active: null });
    expect(r.budgets).toBeUndefined();
  });

  test("a negative or non-finite figure, a long reason and extra fields are refused", () => {
    const bad = (extra: Record<string, unknown>) => report([{ ...budget(), ...extra }]);
    for (const f of ["budget_usd", "spent_usd", "estimated_usd", "left_usd"]) {
      expect(bad({ [f]: -1 })).toBe(false);
      expect(bad({ [f]: Number.POSITIVE_INFINITY })).toBe(false);
      expect(bad({ [f]: Number.NaN })).toBe(false);
    }
    expect(bad({ spend_rate_usd_per_hour: -0.01 })).toBe(false);
    expect(bad({ forecast: Number.NaN })).toBe(false);
    expect(bad({ off: "one\ntwo" })).toBe(false);
    expect(bad({ off: "x".repeat(201) })).toBe(false);
    expect(bad({ keychain: "hitmeup-x" })).toBe(false);
  });
});

describe("the weekly limits a machine reports per provider", () => {
  const report = (limits: unknown) =>
    WorkerReport.safeParse({
      recipes: [{ role: "build", recipe: "b1", family: "gpt" }],
      templates: [],
      slot: 1,
      active: null,
      limits,
    });
  const good = (): Record<string, unknown>[] => [
    {
      tool: "codex",
      left: 0.42,
      resets_at: 1_796_000_000,
      read_at: 1_795_000_000,
      threshold: 0.01,
      paused: true,
      recipes: [{ role: "build", recipe: "b1" }],
    },
    { tool: "claude" },
  ];

  test("a report with limits is valid and round-trips; an unknown share is absent", () => {
    const r = report(good());
    expect(r.success).toBe(true);
    const wire = reportToWire(r.data as WorkerReport) as { limits: Record<string, unknown>[] };
    expect(wire.limits[1]).toEqual({ tool: "claude" });
    expect(WorkerReport.parse(wire)).toEqual(r.data as WorkerReport);
  });

  test("pace fields round-trip, a negative forecast is kept, bad ones are refused", () => {
    const l = good();
    Object.assign(l[0] as Record<string, unknown>, {
      spend_rate: 0.01,
      forecast: -1.8,
      run_share: 0.4,
      build_fix_share: 0.25,
    });
    const r = report(l);
    expect(r.success).toBe(true);
    const wire = reportToWire(r.data as WorkerReport) as { limits: Record<string, unknown>[] };
    expect(wire.limits[0]?.forecast).toBe(-1.8);
    expect(WorkerReport.parse(wire)).toEqual(r.data as WorkerReport);
    const bad = (extra: Record<string, unknown>) => {
      const m = good();
      Object.assign(m[0] as Record<string, unknown>, extra);
      return report(m).success;
    };
    for (const f of ["run_share", "build_fix_share"]) {
      expect(bad({ [f]: 1.1 })).toBe(false);
      expect(bad({ [f]: -0.1 })).toBe(false);
    }
    expect(bad({ spend_rate: -0.1 })).toBe(false);
    expect(bad({ forecast: Number.POSITIVE_INFINITY })).toBe(false);
    expect(bad({ forecast: Number.NaN })).toBe(false);
  });

  test("a report without limits still reads, and writes none", () => {
    const r = WorkerReport.parse({ recipes: [], templates: [], slot: 1, active: null });
    expect(r.limits).toBeUndefined();
    expect((reportToWire(r) as Record<string, unknown>).limits).toBeUndefined();
  });

  test("bad shares, tools, labels, times and long lists are refused, and no account fits", () => {
    for (const share of [1.01, -0.01]) {
      for (const field of ["left", "threshold"]) {
        const l = good();
        (l[0] as Record<string, unknown>)[field] = share;
        expect(report(l).success).toBe(false);
      }
    }
    for (const tool of ["", "Claude", "gemini", "claude code", "/bin/sh"]) {
      const l = good();
      (l[0] as Record<string, unknown>).tool = tool;
      expect(report(l).success).toBe(false);
    }
    const bad = (change: (l: Record<string, unknown>) => void) => {
      const l = good();
      change(l[0] as Record<string, unknown>);
      return report(l).success;
    };
    expect(bad((l) => Object.assign(l, { recipes: [{ role: "build", recipe: "a b" }] }))).toBe(
      false,
    );
    expect(bad((l) => Object.assign(l, { resets_at: -1 }))).toBe(false);
    expect(bad((l) => Object.assign(l, { account: "me@example.com" }))).toBe(false);
    expect(report(Array.from({ length: 9 }, () => ({ tool: "codex" }))).success).toBe(false);
  });
});
