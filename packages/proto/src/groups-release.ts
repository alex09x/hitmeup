/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release of a group (no Rust counterpart): when the work setting
// `release_after_group_merge` is on, one agent Run after the group's merge
// carries out the release rules (version, CHANGELOG, tag, rollout, as the KYB
// entries of the setting `release_rules_keys` say; no text is read for words)
// and reports the
// steps it did. The steps are kept, so a retry after a failure does not do them
// again. Exported through the `groups` namespace.

import { z } from "zod";

/** The most steps one release records. */
export const MAX_RELEASE_STEPS = 50;

/** One step of a release the agent did: a short name (`version bump`) and what came of it. */
export const ReleaseStep = z.strictObject({
  name: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(1_000).default(""),
});
export type ReleaseStep = z.infer<typeof ReleaseStep>;

/** What the release Run reports: the steps it did (also when it failed midway), and why it failed. */
export const ReleaseReport = z
  .strictObject({
    /** The claim this report answers (the job's `attempt`): a report of another claim is ignored. */
    attempt: z.number().int().positive(),
    ok: z.boolean(),
    steps: z.array(ReleaseStep).max(MAX_RELEASE_STEPS).default([]),
    why: z.string().trim().min(1).max(2_000).optional(),
  })
  .refine((r) => r.ok || r.why !== undefined, { message: "A failed release gives its reason." });
export type ReleaseReport = z.infer<typeof ReleaseReport>;

/** The body of a retry of a failed release by a person. */
export const RetryBody = z.strictObject({ if_rev: z.number().int().optional() });
export type RetryBody = z.infer<typeof RetryBody>;
