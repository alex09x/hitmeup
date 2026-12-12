/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The amendments of a plan review approve, applied to the draft plan before
// it is accepted, in this order: notes (remarks about the form of one Ticket's
// criteria, written into that entry's text), unblock (superfluous blocked_by
// dropped), then merge (groups of entries combined into one Ticket,
// work-plan-review-merge.ts). Each names plan entries from 1 of the draft.

import type { Database } from "bun:sqlite";
import type { planReview } from "@hitmeup/proto";
import { type Entry, mergePlan, mergeText } from "./work-plan-review-merge.ts";
import { rule } from "./work-sender.ts";
import { getShape } from "./work-shape.ts";

/** The entries of Request `id`'s draft plan, or null when it has none. */
function draftPlan(tx: Database, id: string): Entry[] | null {
  const plan = getShape(tx, id)?.plan;
  if (plan === null || plan === undefined) return null;
  const v: unknown = JSON.parse(plan);
  return Array.isArray(v) ? (v as Entry[]) : null;
}

/** The number of entries of Request `id`'s draft plan. */
export function planSize(tx: Database, id: string): number {
  return draftPlan(tx, id)?.length ?? 0;
}

/** The first note that names an entry outside a plan of `size` entries, as a message; null when all fit. */
export function badNote(notes: planReview.PlanNote[], size: number): string | null {
  const bad = notes.find((n) => n.ticket > size);
  return bad === undefined
    ? null
    : `A note names entry ${bad.ticket}, but the plan has ${size}. Send the result again with a right number.`;
}

/** The notes of an approve as journal text. */
export const notesText = (notes: planReview.PlanNote[]): string =>
  notes.map((n) => ` Note for Ticket ${n.ticket}: ${n.note}`).join("");

/** The first amendment that names an entry outside the plan, or a dependency the entry does not have, as a message; null when all fit. */
export function badUnblock(
  tx: Database,
  id: string,
  list: planReview.PlanUnblock[],
): string | null {
  if (list.length === 0) return null;
  const entries = draftPlan(tx, id) ?? [];
  for (const u of list) {
    if (u.ticket > entries.length)
      return `An amendment names entry ${u.ticket}, but the plan has ${entries.length}. Send the result again with a right number.`;
    const has = entries[u.ticket - 1]?.blocked_by ?? [];
    const missing = u.blocked_by.find((b) => !has.includes(b));
    if (missing !== undefined)
      return `An amendment drops dependency ${missing} of entry ${u.ticket}, but that entry does not wait for ${missing}. Send the result again with a right dependency.`;
  }
  return null;
}

/** The amendments of an approve as journal text. */
export const unblockText = (list: planReview.PlanUnblock[]): string =>
  list
    .map((u) => ` Removed from Ticket ${u.ticket} blocked_by: ${u.blocked_by.join(", ")}.`)
    .join("");

/** Append each note to the text of the plan entry it names. */
function addNotes(entries: Entry[], notes: planReview.PlanNote[]): void {
  for (const n of notes) {
    const e = entries[n.ticket - 1];
    if (e === undefined) throw rule("A note names an entry outside the plan.");
    e.text = `${e.text ?? ""}\n\nReviewer note: ${n.note}`;
  }
}

/** Drop the named `blocked_by` from the plan entries. */
function dropBlockers(entries: Entry[], list: planReview.PlanUnblock[]): void {
  for (const u of list) {
    const e = entries[u.ticket - 1];
    if (e === undefined) throw rule("An amendment names an entry outside the plan.");
    e.blocked_by = (e.blocked_by ?? []).filter((b) => !u.blocked_by.includes(b));
  }
}

/** An approve result of a plan review. */
export type Approve = Extract<planReview.PlanReviewResult, { kind: "approve" }>;

/** The draft plan of `id` with the notes, the amendments and the merges of `end` applied, or why the merges cannot be. */
function amended(tx: Database, id: string, end: Approve): Entry[] | string | null {
  const entries = draftPlan(tx, id);
  if (entries === null) return null;
  addNotes(entries, end.notes ?? []);
  dropBlockers(entries, end.unblock ?? []);
  return mergePlan(entries, end.merge ?? []);
}

/** The first fault of the merges of `end` against the draft plan after its notes and amendments, or null. */
function badMerge(tx: Database, id: string, end: Approve): string | null {
  if ((end.merge ?? []).length === 0) return null;
  const plan = amended(tx, id, end);
  if (plan === null) return "A merge names entries, but the Request has no plan.";
  return typeof plan === "string" ? plan : null;
}

/** The first fault of the notes, amendments and merges of `end` against the draft plan, or null. */
export const badAmendments = (tx: Database, id: string, end: Approve): string | null =>
  badNote(end.notes ?? [], planSize(tx, id)) ??
  badUnblock(tx, id, end.unblock ?? []) ??
  badMerge(tx, id, end);

/** The notes, amendments and merges of `end` as journal text. */
export const amendText = (end: Approve): string =>
  notesText(end.notes ?? []) + unblockText(end.unblock ?? []) + mergeText(end.merge ?? []);

/** Write the notes, then drop the named blocked_by, then merge the groups of `end` in the draft plan. */
export function applyAmendments(tx: Database, id: string, end: Approve): void {
  const some = (end.notes ?? []).length + (end.unblock ?? []).length + (end.merge ?? []).length > 0;
  if (!some) return;
  const plan = amended(tx, id, end);
  if (plan === null) return;
  if (typeof plan === "string") throw rule(plan);
  tx.query("UPDATE work_shapes SET plan=?2 WHERE request_id=?1").run(id, JSON.stringify(plan));
}
