/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the Coordinator of a Shape Run may do at its end: ask questions, or end
// the Request as covered. One predicate serves both the end (which refuses) and
// the hand-off (which tells the Coordinator), so they cannot disagree.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { originOf } from "./work-ask.ts";
import { reachedTx } from "./work-ask-rounds.ts";
import { pending } from "./work-comments.ts";
import { getShape, type Shape } from "./work-shape.ts";

/** The refusal of a questions result for a Request that is not an ask. */
export const ONE_ROUND =
  "Only one round of questions is allowed. Put any remaining unknowns in Assumptions.";

/**
 * Whether the Coordinator of Request `id` (with shape `shape`) may end with
 * questions. An ask Request is limited by its thread's round limit; any other
 * Request has one round, and none after a return that left no pending round.
 */
export function mayAsk(tx: Database, id: string, shape: Shape): boolean {
  const origin = originOf(tx, id);
  if (origin !== null) return !reachedTx(tx, origin.link_id, origin.ask_id);
  return !(shape.round > 0 || (shape.returns > 0 && !pending(tx, id)));
}

/** Whether a non-ask Request may end as covered: the lead returned it with findings. */
export function mayEndCovered(tx: Database, id: string, shape: Shape): boolean {
  return originOf(tx, id) === null && shape.feedback !== null && shape.feedback !== "";
}

/** `may_ask` and `may_end_covered` of Request `id`, for the hand-off of its Shape Run. */
export function workShapeMay(
  db: ProjectDb,
  id: string,
): { may_ask: boolean; may_end_covered: boolean } {
  return read(db, (c) => {
    const shape = getShape(c, id);
    if (shape === null) return { may_ask: true, may_end_covered: false };
    return { may_ask: mayAsk(c, id, shape), may_end_covered: mayEndCovered(c, id, shape) };
  });
}
