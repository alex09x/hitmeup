/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The candidate of a review Run as its hand-off carries it, with the landed
// mark of a candidate that group review sent back from Done and a fix round
// returned unchanged: its result ref may be gone, so the Runner reviews the
// change as it landed in the group branch.

import { z } from "zod";

const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);

/** The most landed paths a hand-off names (the Queue reports at most as many per Ticket). */
export const LANDED_PATHS_MAX = 5_000;

/**
 * What the server knows of the landing of an unchanged returned candidate:
 * the group branch it landed on, the group review's send-back note as it was
 * written, and the Queue's record of the landing: the commit it put on the
 * branch (`head`) and the branch tip it landed on (`parent`), so that
 * `parent..head` is the Ticket's own change. Both are null when the landing
 * left no such record (an older landing, or a candidate the branch already
 * held). `paths` are the files the Ticket's landing touched, when known.
 */
export const CandidateLanded = z.strictObject({
  branch: z.string().min(1).max(255),
  /** The Ticket's name, `request#n`: its landing commit names it. */
  ticket: z.string().min(1).max(200),
  note: z.string().max(2_000),
  head: sha.nullable(),
  parent: sha.nullable(),
  paths: z.array(z.string().min(1).max(1_000)).max(LANDED_PATHS_MAX).optional(),
});
export type CandidateLanded = z.infer<typeof CandidateLanded>;

/** The candidate of a review hand-off; `landed` only for an unchanged returned candidate. */
export const ReviewCandidate = z.looseObject({
  id: z.string().min(1),
  ref: z.string().nullable(),
  base_sha: sha,
  head_sha: sha,
  landed: CandidateLanded.optional(),
});
export type ReviewCandidate = z.infer<typeof ReviewCandidate>;
