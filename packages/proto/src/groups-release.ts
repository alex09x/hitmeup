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
// carries out the release rules (version, CHANGELOG, tag, rollout, as the knowledge-base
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
    /** The tag the release made: the CI watcher reads the workflow runs of this tag. */
    tag: z.string().trim().min(1).max(200).optional(),
    /** The version the release made: a train's success carries it, and the tag must match it. */
    version: z.string().trim().min(1).max(200).optional(),
    /** The CHANGELOG section the release wrote: a train's success carries it, naming every member Request. */
    changelog: z.string().trim().min(1).max(100_000).optional(),
    /**
     * The Run was cut off (a worker restart), not failed: ok is false, no reason is needed,
     * and the group stays `releasing` for the next Run.
     */
    interrupted: z.boolean().optional(),
  })
  .refine((r) => r.interrupted !== true || !r.ok, {
    message: "An interrupted release is not a success.",
  })
  .refine((r) => r.ok || r.interrupted === true || r.why !== undefined, {
    message: "A failed release gives its reason.",
  });
export type ReleaseReport = z.infer<typeof ReleaseReport>;

/** The body of a claim of a release: the attempt the claim wants (the job's `attempt`); none is the unfenced claim. */
export const ReleaseClaim = z.strictObject({ attempt: z.number().int().positive().optional() });
export type ReleaseClaim = z.infer<typeof ReleaseClaim>;

/** What the CI watcher reports about the release workflow run on a tag. */
export const ReleaseTagReport = z
  .strictObject({
    /** The project's repository the run was read in: the same tag of another repository is not this release. */
    repo: z.string().trim().min(1).max(200),
    tag: z.string().trim().min(1).max(200),
    ok: z.boolean(),
    /** The workflow run the verdict is of. */
    run_url: z.string().trim().min(1).max(2_000),
    /** The release link, for a successful run. */
    release_url: z.string().trim().min(1).max(2_000).optional(),
    /** Why the workflow failed, for a failed run. */
    why: z.string().trim().min(1).max(2_000).optional(),
  })
  .refine((r) => (r.ok ? r.release_url !== undefined : r.why !== undefined), {
    message: "A successful run gives the release link, a failed run its reason.",
  });
export type ReleaseTagReport = z.infer<typeof ReleaseTagReport>;

/** The body of a retry of a failed release by a person. */
export const RetryBody = z.strictObject({ if_rev: z.number().int().optional() });
export type RetryBody = z.infer<typeof RetryBody>;

/** The body of a resume of a waiting group by a person: the note goes to the group journal. */
export const ResumeBody = z.strictObject({
  if_rev: z.number().int().optional(),
  note: z.string().max(4_000).optional(),
});
export type ResumeBody = z.infer<typeof ResumeBody>;
