/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The earlier result a fix starts from, as the hand-off of a Run carries it.

import { z } from "zod";
import { ConflictEvidence } from "./review.ts";

export const HandoffPrevious = z.object({
  ref: z.string().nullable(),
  head_sha: z.string().nullable(),
  run: z.string(),
  conflicts: ConflictEvidence,
  /**
   * True when the earlier result already lies in the group branch (or the
   * base): group review sent the Ticket back from Done. Absent otherwise.
   */
  landed: z.boolean().optional(),
});
export type HandoffPrevious = z.infer<typeof HandoffPrevious>;
