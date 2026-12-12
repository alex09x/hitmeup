/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { z } from "zod";
import { Answer, PlanTicket, shapeResultError } from "./shape.ts";
import { SHAPE_BYTES, TEXT_MAX } from "./shape-limits.ts";

/** A remark of an approve about the form of one Ticket's criteria: the plan entry (from 1) and the note. */
export const PlanNote = z.strictObject({ ticket: z.number().int(), note: z.string() });
export type PlanNote = z.infer<typeof PlanNote>;

/** An amendment of an approve: the plan entry (from 1) and the superfluous `blocked_by` entries to drop from it. */
export const PlanUnblock = z.strictObject({
  ticket: z.number().int(),
  blocked_by: z.array(z.number().int()),
});
export type PlanUnblock = z.infer<typeof PlanUnblock>;

/** The most amendments of one approve, and the most entries of one amendment (a plan has at most 12 Tickets). */
export const UNBLOCK_MAX = 12;

/** A merge of an approve: a group of plan entries (from 1, at least two) combined into one Ticket. */
export const PlanMerge = z.strictObject({ tickets: z.array(z.number().int()) });
export type PlanMerge = z.infer<typeof PlanMerge>;

/** The first fault of the merge groups of an approve (their form, not the plan), or undefined. */
function mergeError(list: PlanMerge[]): string | undefined {
  if (list.length > UNBLOCK_MAX) return "Give at most 12 merge groups.";
  const seen = new Set<number>();
  for (const m of list) {
    if (m.tickets.length < 2 || m.tickets.length > UNBLOCK_MAX)
      return "Give each merge group two to twelve plan entry numbers.";
    for (const t of m.tickets) {
      if (t < 1) return "Give each merge group plan entry numbers from 1.";
      if (seen.has(t)) return `A merge names entry ${t} twice; give each entry once.`;
      seen.add(t);
    }
  }
  return undefined;
}

export const PlanReviewResultShape = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("approve"),
    why: z.string(),
    notes: z.array(PlanNote).optional(),
    unblock: z.array(PlanUnblock).optional(),
    merge: z.array(PlanMerge).optional(),
  }),
  z.strictObject({ kind: z.literal("return"), remarks: z.string() }),
  z.strictObject({
    kind: z.literal("person"),
    question: z.strictObject({
      text: z.string(),
      options: z.array(z.string()),
      recommended: z.number().int(),
      why: z.string(),
    }),
  }),
]);
export type PlanReviewResult = z.infer<typeof PlanReviewResultShape>;

const validText = (s: string, max: number) =>
  s.trim() !== "" && [...s].length <= max && !s.includes("\0");

/** The first review rule broken, or undefined for a valid result. */
export function planReviewError(r: PlanReviewResult): string | undefined {
  if (new TextEncoder().encode(JSON.stringify(r)).length > SHAPE_BYTES)
    return "The plan review result is too large.";
  if (r.kind === "approve" && !validText(r.why, TEXT_MAX))
    return "Give a reason of one to 16000 characters.";
  if (r.kind === "approve" && r.notes?.some((n) => n.ticket < 1 || !validText(n.note, TEXT_MAX)))
    return "Give each note a plan entry number from 1 and a text of one to 16000 characters.";
  if (
    r.kind === "approve" &&
    r.unblock !== undefined &&
    (r.unblock.length > UNBLOCK_MAX ||
      r.unblock.some(
        (u) =>
          u.ticket < 1 ||
          u.blocked_by.length < 1 ||
          u.blocked_by.length > UNBLOCK_MAX ||
          u.blocked_by.some((b) => b < 1),
      ))
  )
    return "Give each amendment a plan entry number from 1 and a non-empty list of dependency numbers from 1.";
  if (r.kind === "approve" && r.merge !== undefined) {
    const e = mergeError(r.merge);
    if (e) return e;
  }
  if (r.kind === "return" && !validText(r.remarks, TEXT_MAX))
    return "Give remarks of one to 16000 characters.";
  if (r.kind === "person") {
    const q = r.question;
    if (
      !validText(q.text, 240) ||
      q.options.length < 2 ||
      q.options.length > 5 ||
      q.options.some((s) => !validText(s, 150)) ||
      q.recommended < 1 ||
      q.recommended > q.options.length
    )
      return "Give a short question with two to five short options and one recommendation.";
    if (!validText(q.why, TEXT_MAX)) return "Give a reason of one to 16000 characters.";
  }
  return undefined;
}

export const PlanReviewResult = PlanReviewResultShape.superRefine((r, ctx) => {
  const error = planReviewError(r);
  if (error) ctx.addIssue({ code: "custom", message: error });
});

const PlanQuestionShape = z.strictObject({
  text: z.string(),
  options: z.array(z.string()),
  recommended: z.number().int(),
  why: z.string(),
});

/**
 * The lead's decision on a plan the reviews could not settle: approve it as it
 * is, edit it (the full spec and Tickets, which replace the draft), or call a
 * person with a question.
 */
export const PlanLeadResultShape = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("approve"), why: z.string() }),
  z.strictObject({
    kind: z.literal("edit"),
    why: z.string(),
    spec: z.string(),
    tickets: z.array(PlanTicket),
  }),
  z.strictObject({ kind: z.literal("person"), question: PlanQuestionShape }),
]);
export type PlanLeadResult = z.infer<typeof PlanLeadResultShape>;

/** The first rule the lead's result breaks (an edit has a planner's limits), or undefined. */
export function planLeadError(r: PlanLeadResult): string | undefined {
  if (r.kind !== "edit") return planReviewError(r);
  if (!validText(r.why, TEXT_MAX)) return "Give a reason of one to 16000 characters.";
  return shapeResultError({ kind: "draft", spec: r.spec, assumptions: [], tickets: r.tickets });
}

export const PlanLeadResult = PlanLeadResultShape.superRefine((r, ctx) => {
  const error = planLeadError(r);
  if (error) ctx.addIssue({ code: "custom", message: error });
});

/** A person's decision on a plan review question: pick an option, or return the draft with a note. */
export const PlanDecision = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pick"),
    if_rev: z.number().int(),
    option: z.number().int(),
  }),
  z.strictObject({
    kind: z.literal("return"),
    if_rev: z.number().int(),
    note: z.string(),
    option: z.number().int().optional(),
  }),
]);
export type PlanDecision = z.infer<typeof PlanDecision>;

/** Context supplied to the review runner. */
export const PlanReviewRequest = z.strictObject({
  text: z.string(),
  answers: z.array(Answer),
  spec: z.string(),
  plan: z.array(PlanTicket),
  rules: z.string(),
});
export type PlanReviewRequest = z.infer<typeof PlanReviewRequest>;
