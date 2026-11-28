/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Comment anchors and answers, and a Run's model route, as the Rust tests
// check them (tests/work_comments.rs, route.rs).

import { describe, expect, test } from "bun:test";
import {
  Answer,
  answersError,
  Draft,
  draftsError,
  Range,
  type Replacement,
  Replacement as ReplacementSchema,
  Route,
  refusal,
  refused,
  resolve,
  routeSummary,
} from "../src/index.ts";

const fields = () => new Map([["body", "é🦀e\u{301} 🦀"]]);
const replacement = (): Replacement => ({
  target: "body",
  quote: "🦀",
  occurrence: 2,
  range: { start: 5, end: 6 },
});
const draft = (d: Partial<Draft>): Draft => ({ thread_id: null, anchor: null, body: "x", ...d });

describe("comments", () => {
  test("offsets count Unicode scalars and quotes are the original text", () => {
    const anchor = resolve(replacement(), fields());
    expect(anchor?.range).toEqual({ start: 5, end: 6 });
    const d = draft({ anchor: anchor ?? null, body: "A comment" });
    expect(draftsError([d], fields())).toBeUndefined();
    expect(
      draftsError(
        [
          draft({
            ...d,
            anchor: { ...(anchor as NonNullable<typeof anchor>), range: { start: 4, end: 6 } },
          }),
        ],
        fields(),
      ),
    ).toBeDefined();
    const r = { ...replacement(), quote: "é", occurrence: null, range: null };
    expect(resolve(r, fields())?.range.end).toBe(1);
    expect(resolve({ ...r, quote: "e\u{301}" }, fields())?.range.end).toBe(4);
  });

  test("ambiguous, stale and invalid replacements", () => {
    const r = { ...replacement(), occurrence: null };
    expect(resolve(r, fields())).toBeUndefined();
    for (const occurrence of [0, 3, 1])
      expect(resolve({ ...r, occurrence }, fields())).toBeUndefined();
    const first = { ...r, occurrence: 1, range: { start: 1, end: 2 } };
    expect(resolve(first, fields())).toBeDefined();
    expect(resolve({ ...first, target: "missing" }, fields())).toBeUndefined();
    expect(resolve({ ...first, quote: "stale" }, fields())).toBeUndefined();
  });

  test("draft shapes, duplicates and limits", () => {
    const reply = draft({ thread_id: "thread-1", body: "🦀".repeat(2000) });
    expect(draftsError([reply], fields())).toBeUndefined();
    expect(draftsError([reply, reply], fields())).toBeDefined();
    const both = { ...reply, anchor: { target: "body", quote: "é", range: { start: 0, end: 1 } } };
    expect(draftsError([both], fields())).toBeDefined();
    expect(draftsError([{ ...reply, thread_id: null }], fields())).toBeDefined();
    for (const body of ["\0", " ", "🦀".repeat(2001)])
      expect(draftsError([{ ...reply, body }], fields())).toBeDefined();
    expect(
      draftsError(
        Array.from({ length: 33 }, (_, i) => ({ ...reply, thread_id: `t${i}` })),
        fields(),
      ),
    ).toBeDefined();
  });

  test("answers need exact unique ids", () => {
    const a: Answer = {
      id: "thread-1",
      disposition: "done",
      reason: "Resolved",
      replacement: null,
    };
    expect(answersError([a], [a.id])).toBeUndefined();
    expect(answersError([], [a.id])).toBeDefined();
    expect(answersError([a], [])).toBeDefined();
    expect(answersError([a, a], [a.id])).toBeDefined();
    expect(answersError([a], ["thread-1", "thread-1"])).toBeDefined();
    for (const id of ["", "bad id", "bad\0id"])
      expect(answersError([{ ...a, id }], [id])).toBeDefined();
    for (const reason of ["\0", " ", "x".repeat(2001)])
      expect(answersError([{ ...a, reason }], [a.id])).toBeDefined();
  });

  test("write fields are strict and dispositions snake_case", () => {
    const valid = { id: "a", disposition: "not_done", reason: "pending" };
    expect(Answer.parse(valid)).toMatchObject({ disposition: "not_done", replacement: null });
    expect(Answer.safeParse({ ...valid, disposition: "Done" }).success).toBe(false);
    expect(Answer.safeParse({ ...valid, extra: true }).success).toBe(false);
    expect(Range.safeParse({ start: 0, end: 1, extra: 0 }).success).toBe(false);
    expect(Draft.safeParse({ body: "x", extra: 0 }).success).toBe(false);
    expect(Draft.parse({ body: "x", thread_id: null })).toEqual({
      body: "x",
      thread_id: null,
      anchor: null,
    });
    expect(ReplacementSchema.safeParse({ target: "body", quote: "é", extra: 0 }).success).toBe(
      false,
    );
  });

  test("a field named __proto__ is an ordinary field", () => {
    const f = new Map([["__proto__", "text"]]);
    expect(
      resolve({ target: "__proto__", quote: "text", occurrence: null, range: null }, f)?.range,
    ).toEqual({ start: 0, end: 4 });
  });
});

describe("routes", () => {
  const route = () => ({
    tool: "claude",
    model: "claude-sonnet-5-5",
    effort: "medium",
    source: "jev" as const,
    confidence: 0.77,
    second: { model: "claude-opus-5-5", probability: 0.12 },
    sent_to: "api.typesafe.ai",
    quota: { weekly_left: 0.41, resets_at: 1_796_000_000 },
  });
  const ok = (v: unknown) => Route.safeParse(v).success;

  test("a route is bounded display data", () => {
    expect(ok(route())).toBe(true);
    expect(ok({ ...route(), effort: "max" })).toBe(false);
    expect(ok({ ...route(), confidence: 1.5 })).toBe(false);
    expect(ok({ ...route(), sent_to: "https://api.typesafe.ai/v1" })).toBe(false);
    expect(ok({ ...route(), why: "two\nlines" })).toBe(false);
    expect(ok({ tool: "t", model: "m", source: "default", tier: "fast" })).toBe(false);
    expect(routeSummary(Route.parse(route()))).toBe(
      "claude claude-sonnet-5-5, effort medium, chosen by Jev (confidence 0.77)",
    );
    expect(routeSummary(Route.parse({ tool: "t", model: "m", source: "default" }))).toBe(
      "t m, recipe default",
    );
  });

  test("a refused Run carries its waiting reason", () => {
    expect(refusal(refused(" all agents are over their limits "))).toBe(
      "all agents are over their limits",
    );
    expect(refusal("exit 1")).toBeUndefined();
  });
});
