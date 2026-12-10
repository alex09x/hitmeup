/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead agent: its settings, decisions, end and answer bodies, Ticket view.

import { describe, expect, test } from "bun:test";
import { lead, settings, TEXT_MAX } from "../src/index.ts";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;
const why = (
  schema: { safeParse(v: unknown): { error?: { issues: { message: string }[] } } },
  v: unknown,
) => schema.safeParse(v).error?.issues.map((i) => i.message) ?? [];

const reason = "The reviews keep asking for a check nobody ran.";
const piece = { title: "Cut the loader", text: "", criteria: ["It loads."], profile: "default" };
const decision = {
  rewrite: { kind: "rewrite", reason, ...piece },
  split: { kind: "split", reason, tickets: [piece, { ...piece, blocked_by: [1] }] },
  replan: { kind: "replan", reason },
  close: { kind: "close", reason, outcome: "superseded", replaced_by: "site#4" },
  accept: { kind: "accept", reason, candidate: "a".repeat(40) },
  ask: {
    kind: "ask",
    reason,
    question: "Keep the old API?",
    options: ["Yes", "No"],
    recommended: 2,
  },
};

describe("settings", () => {
  test("lead_rounds_max is 1 to 10 and 2 by default", () => {
    expect(settings.defaults().lead_rounds_max).toBe(2);
    expect(settings.check("lead_rounds_max", 1).ok).toBe(true);
    expect(settings.check("lead_rounds_max", 10).ok).toBe(true);
    for (const v of [0, 11, 1.5, "2", true]) {
      expect(settings.check("lead_rounds_max", v).ok).toBe(false);
    }
    const r = settings.check("lead_rounds_max", 11);
    expect(r.ok === false && r.why.startsWith("`lead_rounds_max`: ")).toBe(true);
  });

  test("lead_model is a string, empty by default", () => {
    expect(settings.defaults().lead_model).toBe("");
    expect(settings.check("lead_model", "").ok).toBe(true);
    expect(settings.check("lead_model", "model-x").ok).toBe(true);
    expect(settings.check("lead_model", 5).ok).toBe(false);
    expect(settings.check("lead_model", "m".repeat(settings.LEAD_MODEL_MAX + 1)).ok).toBe(false);
  });
});

describe("decision", () => {
  test("each of the six kinds is accepted", () => {
    for (const d of Object.values(decision)) expect(ok(lead.Decision, d)).toBe(true);
  });

  test("an unknown kind and a missing kind are refused", () => {
    expect(ok(lead.Decision, { kind: "retry", reason })).toBe(false);
    expect(ok(lead.Decision, { reason })).toBe(false);
  });

  test("every kind needs a reason", () => {
    for (const d of Object.values(decision)) {
      expect(ok(lead.Decision, { ...d, reason: "  " })).toBe(false);
      expect(ok(lead.Decision, { ...d, reason: undefined })).toBe(false);
    }
    expect(why(lead.Decision, { ...decision.replan, reason: "" })).toContain("`reason` is empty.");
    expect(ok(lead.Decision, { ...decision.replan, reason: "r".repeat(TEXT_MAX + 1) })).toBe(false);
  });

  test("rewrite uses the Ticket limits and error texts", () => {
    expect(why(lead.Decision, { ...decision.rewrite, title: "" })).toContain("`title` is empty.");
    expect(ok(lead.Decision, { ...decision.rewrite, criteria: [] })).toBe(false);
    expect(ok(lead.Decision, { ...decision.rewrite, text: "t".repeat(TEXT_MAX + 1) })).toBe(false);
    expect(ok(lead.Decision, { ...decision.rewrite, extra: 1 })).toBe(false);
  });

  test("a split needs two Tickets, and blocked_by stays inside it", () => {
    expect(ok(lead.Decision, { ...decision.split, tickets: [piece] })).toBe(false);
    expect(ok(lead.Decision, { ...decision.split, tickets: [] })).toBe(false);
    expect(
      ok(lead.Decision, { ...decision.split, tickets: [piece, { ...piece, blocked_by: [3] }] }),
    ).toBe(false);
    expect(
      ok(lead.Decision, { ...decision.split, tickets: [piece, { ...piece, blocked_by: [2] }] }),
    ).toBe(false);
    expect(
      ok(lead.Decision, { ...decision.split, tickets: [piece, { ...piece, title: "" }] }),
    ).toBe(false);
  });

  test("close is cancelled, or superseded with the replacing Ticket", () => {
    expect(ok(lead.Decision, { kind: "close", reason, outcome: "cancelled" })).toBe(true);
    expect(ok(lead.Decision, { kind: "close", reason, outcome: "superseded" })).toBe(false);
    expect(ok(lead.Decision, { ...decision.close, outcome: "cancelled" })).toBe(false);
    expect(ok(lead.Decision, { ...decision.close, outcome: "gone" })).toBe(false);
  });

  test("accept names the candidate", () => {
    expect(ok(lead.Decision, { kind: "accept", reason })).toBe(false);
  });

  test("ask has two to five options and a recommendation among them", () => {
    const ask = decision.ask;
    const opts = (n: number) => Array.from({ length: n }, (_, i) => `Option ${i + 1}`);
    expect(ok(lead.Decision, { ...ask, options: opts(1), recommended: 1 })).toBe(false);
    expect(ok(lead.Decision, { ...ask, options: opts(2), recommended: 1 })).toBe(true);
    expect(ok(lead.Decision, { ...ask, options: opts(5), recommended: 5 })).toBe(true);
    expect(ok(lead.Decision, { ...ask, options: opts(6), recommended: 1 })).toBe(false);
    expect(ok(lead.Decision, { ...ask, recommended: 0 })).toBe(false);
    expect(ok(lead.Decision, { ...ask, recommended: 3 })).toBe(false);
    expect(ok(lead.Decision, { ...ask, question: "" })).toBe(false);
    expect(ok(lead.Decision, { ...ask, options: ["Yes", " "] })).toBe(false);
  });
});

describe("bodies and views", () => {
  test("the end has one decision or a failure", () => {
    const base = { fence: 3, key: "k1" };
    expect(ok(lead.EndBody, { ...base, decision: decision.replan })).toBe(true);
    expect(ok(lead.EndBody, { ...base, failed: "the agent stopped" })).toBe(true);
    expect(ok(lead.EndBody, base)).toBe(false);
    expect(ok(lead.EndBody, { ...base, decision: decision.replan, failed: "x" })).toBe(false);
    expect(ok(lead.EndBody, { ...base, decision: { kind: "x", reason } })).toBe(false);
  });

  test("the person's answer is an option from 1, with optional words", () => {
    expect(ok(lead.AnswerBody, { option: 2 })).toBe(true);
    expect(ok(lead.AnswerBody, { option: 1, text: "Keep it small." })).toBe(true);
    expect(ok(lead.AnswerBody, { option: 0 })).toBe(false);
    expect(ok(lead.AnswerBody, { option: 1.5 })).toBe(false);
  });

  test("claim, renew and the Ticket view", () => {
    expect(ok(lead.ClaimBody, { key: "k", allowed: [] })).toBe(true);
    expect(ok(lead.ClaimBody, { allowed: [] })).toBe(false);
    expect(ok(lead.RenewBody, { fence: 4 })).toBe(true);
    expect(ok(lead.RenewBody, {})).toBe(false);
    expect(lead.TicketLead.parse({ rounds_used: 0, rounds_max: 2 })).toEqual({
      rounds_used: 0,
      rounds_max: 2,
      latest: null,
      question: null,
    });
    expect(
      ok(lead.TicketLead, {
        rounds_used: 1,
        rounds_max: 2,
        latest: { round: 1, kind: "ask", reason, at: 5 },
        question: { question: "Keep it?", options: ["Yes", "No"], recommended: 1, asked_at: 5 },
      }),
    ).toBe(true);
  });

  test("the hand-off carries the whole history", () => {
    const handoff = {
      run: { id: "R1", fence: 1, purpose: "lead", lease_ms: 60_000, lease_remaining_ms: 59_000 },
      round: 1,
      rounds_max: 2,
      request: {
        name: "alpha#1",
        code: "alpha#1",
        title: "Faster loader",
        text: "",
        spec: "Spec.",
      },
      ticket: {
        name: "alpha#1.2",
        title: "Cut the loader",
        text: "",
        criteria: ["It loads."],
        profile: "default",
        cause: "cannot_check",
      },
      runs: [
        { id: "R2", purpose: "build", state: "done", at: 1 },
        {
          id: "R3",
          purpose: "review",
          state: "done",
          verdict: {
            criteria: [{ id: "c1", outcome: "cannot_check", reason: "tests were not run" }],
          },
          at: 2,
        },
      ],
      repo: {
        name: "main",
        url: "https://example.test/r.git",
        base: "main",
        base_sha: "b".repeat(40),
      },
    };
    expect(ok(lead.Handoff, handoff)).toBe(true);
    expect(ok(lead.Handoff, { ...handoff, ticket: { ...handoff.ticket, cause: "other" } })).toBe(
      false,
    );
  });
});
