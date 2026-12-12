/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The notes of a plan review approve: remarks about the form of one Ticket's
// criteria. A note names a plan entry (from 1); it is written into that
// entry's text before the plan is accepted.

import type { Database } from "bun:sqlite";
import type { planReview } from "@hitmeup/proto";
import { rule } from "./work-sender.ts";
import { getShape } from "./work-shape.ts";

/** The number of entries of Request `id`'s draft plan. */
export function planSize(tx: Database, id: string): number {
  const plan = getShape(tx, id)?.plan;
  if (plan === null || plan === undefined) return 0;
  const v: unknown = JSON.parse(plan);
  return Array.isArray(v) ? v.length : 0;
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
  const plan = getShape(tx, id)?.plan;
  const v: unknown = plan === null || plan === undefined ? [] : JSON.parse(plan);
  const entries = Array.isArray(v) ? (v as { blocked_by?: number[] }[]) : [];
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

/** Drop the named `blocked_by` from the plan entries, before the plan is accepted. */
export function applyUnblock(tx: Database, id: string, list: planReview.PlanUnblock[]): void {
  if (list.length === 0) return;
  const plan = getShape(tx, id)?.plan;
  if (plan === null || plan === undefined) return;
  const entries = JSON.parse(plan) as { blocked_by?: number[] }[];
  for (const u of list) {
    const e = entries[u.ticket - 1];
    if (e === undefined) throw rule("An amendment names an entry outside the plan.");
    e.blocked_by = (e.blocked_by ?? []).filter((b) => !u.blocked_by.includes(b));
  }
  tx.query("UPDATE work_shapes SET plan=?2 WHERE request_id=?1").run(id, JSON.stringify(entries));
}

/** An approve result of a plan review. */
export type Approve = Extract<planReview.PlanReviewResult, { kind: "approve" }>;

/** The first fault of the notes and amendments of `end` against the draft plan, or null. */
export const badAmendments = (tx: Database, id: string, end: Approve): string | null =>
  badNote(end.notes ?? [], planSize(tx, id)) ?? badUnblock(tx, id, end.unblock ?? []);

/** The notes and amendments of `end` as journal text. */
export const amendText = (end: Approve): string =>
  notesText(end.notes ?? []) + unblockText(end.unblock ?? []);

/** Write the notes and apply the amendments of `end` to the draft plan. */
export function applyAmendments(tx: Database, id: string, end: Approve): void {
  addNotes(tx, id, end.notes ?? []);
  applyUnblock(tx, id, end.unblock ?? []);
}

/** Append each note to the text of the plan entry it names, before the plan is accepted. */
export function addNotes(tx: Database, id: string, notes: planReview.PlanNote[]): void {
  if (notes.length === 0) return;
  const plan = getShape(tx, id)?.plan;
  if (plan === null || plan === undefined) return;
  const entries = JSON.parse(plan) as { text?: string }[];
  for (const n of notes) {
    const e = entries[n.ticket - 1];
    if (e === undefined) throw rule("A note names an entry outside the plan.");
    e.text = `${e.text ?? ""}\n\nReviewer note: ${n.note}`;
  }
  tx.query("UPDATE work_shapes SET plan=?2 WHERE request_id=?1").run(id, JSON.stringify(entries));
}
