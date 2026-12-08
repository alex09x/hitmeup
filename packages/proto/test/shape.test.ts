/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shape results, plans and answers, as the Rust module test checks them
// (shape.rs), with the plan rules.

import { describe, expect, test } from "bun:test";
import { shape } from "../src/index.ts";
import * as shapeLimits from "../src/shape-limits.ts";

const { Answer, ShapeResult, planError, resolveAnswer, specText } = shape;

const question = (recommended: number) => ({ text: "Choose.", options: ["A", "B"], recommended });
const ticket = (blocked_by: number[] = []) => ({
  title: "T",
  criteria: ["works"],
  profile: "hm",
  blocked_by,
});
const plan = (...t: ReturnType<typeof ticket>[]) => t.map((x) => shape.PlanTicket.parse(x));

describe("shape answer without work", () => {
  test("an answer has words within the text limit and no other field", () => {
    expect(ShapeResult.safeParse({ kind: "answer", text: "Use the v2 route." }).success).toBe(true);
    expect(ShapeResult.safeParse({ kind: "answer", text: "  " }).success).toBe(false);
    expect(ShapeResult.safeParse({ kind: "answer", text: "x".repeat(16_001) }).success).toBe(false);
    expect(ShapeResult.safeParse({ kind: "answer", text: "ok", spec: "s" }).success).toBe(false);
    expect(ShapeResult.safeParse({ kind: "answer" }).success).toBe(false);
  });
});

describe("shape", () => {
  test("an answer names every question or takes all recommendations", () => {
    const questions = [question(2), question(1)];
    const answer = (choices: string | null, recommended = false) =>
      Answer.parse({ round: 1, if_rev: 2, choices, recommended });
    expect(resolveAnswer(answer(null, true), questions)).toEqual([2, 1]);
    expect(resolveAnswer(answer("1a"), questions)).toContain("questions 2");
    expect(resolveAnswer(answer("2b, 1A"), questions)).toEqual([1, 2]);
    expect(typeof resolveAnswer(answer("1a,\n2b"), questions)).toBe("string");
    expect(resolveAnswer(answer("1a, 1b"), questions)).toBe("Invalid or repeated choice: 1b.");
    expect(resolveAnswer(answer("1c, 2a"), questions)).toBe("Invalid or repeated choice: 1c.");
    expect(resolveAnswer(answer("é, 2a"), questions)).toBe("Invalid or repeated choice: é.");
    expect(resolveAnswer(answer("1ab"), questions)).toBe("Invalid choice: 1ab.");
    expect(typeof resolveAnswer(answer("1a", true), questions)).toBe("string");
    expect(typeof resolveAnswer(answer(null), questions)).toBe("string");
  });

  test("questions and drafts are bounded", () => {
    const ok = (v: unknown) => ShapeResult.safeParse(v).success;
    expect(ok({ kind: "questions", questions: [question(1)] })).toBe(true);
    expect(ok({ kind: "questions", questions: [question(3)] })).toBe(false);
    expect(ok({ kind: "questions", questions: [] })).toBe(false);
    expect(ok({ kind: "draft", spec: "Do it.", tickets: [ticket()] })).toBe(true);
    expect(ok({ kind: "draft", spec: " ", tickets: [ticket()] })).toBe(false);
    expect(ok({ kind: "draft", spec: "x", tickets: [ticket()], extra: 1 })).toBe(false);
    expect(specText(" Spec ", [" one "])).toBe("Spec\n\n## Assumptions\n- one\n");
  });

  test("a plan names real blockers once and has no cycle", () => {
    expect(planError(plan(ticket(), ticket([1])))).toBeUndefined();
    expect(planError(plan(ticket([3]), ticket()))).toBe(
      "Plan Ticket 1 blocked_by[1] must be a plan Ticket number from 1 to 2.",
    );
    expect(planError(plan(ticket(), ticket([1, 1])))).toContain("repeats dependency 1");
    expect(planError(plan(ticket([3]), ticket([1]), ticket([2])))).toBe(
      "Plan blocked_by dependency cycle: Ticket 1 -> Ticket 3 -> Ticket 2 -> Ticket 1; remove a dependency in this cycle.",
    );
    expect(planError(plan(ticket(), ticket([2])))).toContain("Ticket 2 -> Ticket 2");
    expect(planError(plan({ ...ticket(), profile: "Hm" }))).toContain("lowercase ASCII");
    expect(planError([])).toBe("A plan needs one to twelve Tickets.");
  });
});

// tests/shape.rs: every plan error names its Ticket, field and bound.
describe("plan errors", () => {
  const { CRITERIA_MAX, CRITERION_MAX, PLAN_MAX, TEXT_MAX, TITLE_MAX } = shapeLimits;
  const base = (): shape.PlanTicket => ({
    title: "Implement feature",
    text: "",
    criteria: ["Feature works"],
    profile: "rust-dev1",
    blocked_by: [],
  });
  const draft = (tickets: shape.PlanTicket[]) =>
    shape.shapeResultError({ kind: "draft", spec: "A valid spec", assumptions: [], tickets });
  const invalid = (change: Partial<shape.PlanTicket>, expected: string) =>
    expect(draft([base(), { ...base(), ...change }])).toBe(expected);
  const more = (c: string) => ({ criteria: [...base().criteria, c] });

  test("ticket text errors identify the field and bound", () => {
    invalid({ title: " \n" }, "Plan Ticket 2 title must not be blank.");
    invalid(
      { title: "x".repeat(TITLE_MAX + 1) },
      "Plan Ticket 2 title must be at most 120 characters.",
    );
    invalid({ title: "x\0" }, "Plan Ticket 2 title must not contain NUL characters.");
    invalid(
      { text: "x".repeat(TEXT_MAX + 1) },
      "Plan Ticket 2 text must be at most 16000 characters.",
    );
    invalid({ text: "\0" }, "Plan Ticket 2 text must not contain NUL characters.");
  });

  test("criteria errors identify the entry and bound", () => {
    for (const n of [0, CRITERIA_MAX + 1]) {
      invalid(
        { criteria: Array(n).fill("ok") },
        "Plan Ticket 2 criteria must contain 1 to 20 entries.",
      );
    }
    invalid(more(" "), "Plan Ticket 2 criteria[2] must not be blank.");
    invalid(
      more("é".repeat(CRITERION_MAX + 1)),
      "Plan Ticket 2 criteria[2] must be at most 16000 characters.",
    );
    invalid(more("x\0"), "Plan Ticket 2 criteria[2] must not contain NUL characters.");
  });

  test("profile errors describe the byte and ASCII rules", () => {
    for (const profile of ["", "x".repeat(41), "é".repeat(21)]) {
      invalid({ profile }, "Plan Ticket 2 profile must contain 1 to 40 bytes.");
    }
    for (const profile of ["Rust", "rust_dev", "é", " ", "x\0"]) {
      invalid(
        { profile },
        "Plan Ticket 2 profile must contain only lowercase ASCII letters, digits or hyphens.",
      );
    }
  });

  test("dependency errors identify the invalid value", () => {
    for (const n of [0, 3, Number.MAX_SAFE_INTEGER]) {
      invalid(
        { blocked_by: [n] },
        "Plan Ticket 2 blocked_by[1] must be a plan Ticket number from 1 to 2.",
      );
    }
    invalid(
      { blocked_by: [1, 1] },
      "Plan Ticket 2 blocked_by[2] repeats dependency 1; dependencies must be unique.",
    );
  });

  test("cycles report their actual members, including self-dependencies", () => {
    invalid(
      { blocked_by: [2] },
      "Plan blocked_by dependency cycle: Ticket 2 -> Ticket 2; remove a dependency in this cycle.",
    );
    const t = [base(), base(), base(), base()].map((x, i) => ({
      ...x,
      blocked_by: [[2], [3], [2], []][i] ?? [],
    }));
    expect(draft(t)).toBe(
      "Plan blocked_by dependency cycle: Ticket 2 -> Ticket 3 -> Ticket 2; remove a dependency in this cycle.",
    );
  });

  test("the bounds themselves and forward dependencies stay valid", () => {
    const t = Array.from({ length: PLAN_MAX }, (_, i) => ({
      ...base(),
      blocked_by: i < PLAN_MAX - 1 ? [i + 2] : [],
    }));
    t[0] = {
      ...(t[0] as shape.PlanTicket),
      title: "é".repeat(TITLE_MAX),
      text: "é".repeat(TEXT_MAX),
      criteria: Array(CRITERIA_MAX).fill("é".repeat(CRITERION_MAX)),
      profile: "a".repeat(40),
    };
    const before = JSON.stringify(t);
    expect(draft(t)).toBeUndefined();
    expect(JSON.stringify(t)).toBe(before);
    expect(draft([base()])).toBeUndefined();
    expect(draft([])).toBe("A plan needs one to twelve Tickets.");
    expect(draft(Array(PLAN_MAX + 1).fill(base()))).toBe("A plan needs one to twelve Tickets.");
  });
});
