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
