/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The reviewer's landing note on a candidate: text the Queue adds to the body of the
// landing commit. It is read from the newest stored verdict on that candidate.

import { review } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { workReviewFeedback } from "@hitmeup/store/src/project/work-review.ts";

/** The landing note of the newest verdict on `candidate` of Ticket `ticket`; undefined when it has none. */
export function landingNote(db: ProjectDb, ticket: string, candidate: string): string | undefined {
  const raw = workReviewFeedback(db, ticket, candidate);
  if (raw === null) return undefined;
  try {
    const note = (JSON.parse(raw) as { landing_note?: unknown }).landing_note;
    return typeof note === "string" && review.landingNoteError(note) === undefined
      ? note
      : undefined;
  } catch {
    return undefined;
  }
}
