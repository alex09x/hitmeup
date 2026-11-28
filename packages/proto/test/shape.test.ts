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

const { Answer, ShapeResult, planError, resolveAnswer, specText } = shape;

const question = (recommended: number) => ({ text: "Choose.", options: ["A", "B"], recommended });
const ticket = (blocked_by: number[] = []) => ({
  title: "T",
  criteria: ["works"],
  profile: "hm",
  blocked_by,
});
const plan = (...t: ReturnType<typeof ticket>[]) => t.map((x) => shape.PlanTicket.parse(x));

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
