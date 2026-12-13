/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group merge Run: a Queue-side job that merges the base into the branch of
// a group when they conflict. The server lists the job for a worker lane, the
// lane claims it and reports a result, the Queue lands the result on the group
// branch by fast-forward only and reports landed, stale or refused. These are
// the wire shapes they share.

import { z } from "zod";
import { GROUP_CONFLICT_PATHS_MAX } from "./group-conflict.ts";
import { Rules } from "./rules.ts";

/** Failed attempts of one group's merge before it waits for the lead. A branch that moved is not an attempt, and repeats after it have no cap. */
export const GROUP_MERGE_ATTEMPTS = 2;

/** The longest reason of a failed Run or a refused landing, in characters. */
export const GROUP_MERGE_REASON_MAX = 2000;

/** Time a continuously reported refusal stands before the lead is notified. */
export const GROUP_MERGE_REFUSAL_LEAD_DELAY_MS = 20 * 60 * 1000;

/** Time without a refusal report before the reason is withdrawn. */
export const GROUP_MERGE_REFUSAL_EXPIRY_MS = 5 * 60 * 1000;

/**
 * Age after which the Queue's measurement of a group branch (how far it is behind the base) is
 * stale: a group that waits on its branch (a merge reason, or Tickets that wait for the lead after
 * a conflict) is measured again, and a person's resume does not count on an older measurement.
 */
export const GROUP_BRANCH_RECHECK_MS = 5 * 60 * 1000;

const text = (max: number) => z.string().min(1).max(max);
const sha = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, { error: "not a full Git object id" });
const paths = z
  .array(z.string().min(1).max(500))
  .max(GROUP_CONFLICT_PATHS_MAX)
  .default(() => []);
const reason = text(GROUP_MERGE_REASON_MAX);

/** The Run ref of a group merge Run (kept in the store; never pushed to the remote). */
export function groupMergeRunRef(group: string, runId: string): string {
  const low = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return `refs/heads/hmu/merge-${low(group)}/${low(runId)}`;
}

/** The check profile the Run needs: its name and the check commands. */
export const GroupMergeProfile = z.strictObject({
  name: text(120),
  checks: z
    .array(z.array(z.string().max(2048)).min(1).max(64))
    .max(32)
    .default(() => []),
  timeout_s: z.number().int().min(1).max(86_400),
});
export type GroupMergeProfile = z.infer<typeof GroupMergeProfile>;

/** The merge job the server lists for a lane. */
export const GroupMergeJob = z.strictObject({
  project: text(80),
  group: text(80),
  /** The group branch the base is merged into. */
  branch: text(255),
  repo: text(255),
  repo_url: text(2000),
  /** The name of the base branch. */
  base: text(255),
  /** The configured repository base, when the Run merges a different branch. */
  repo_base: text(255).optional(),
  consolidation: z.literal(true).optional(),
  paths,
  /** 1 or 2: the failed attempts so far plus one. */
  attempt: z.number().int().min(1).max(GROUP_MERGE_ATTEMPTS),
  profile: GroupMergeProfile,
  rules: Rules,
  /** The time limit of the Run, in seconds. */
  run_limit_s: z.number().int().min(1).max(86_400),
});
export type GroupMergeJob = z.infer<typeof GroupMergeJob>;

/** The reply to a claim: the id and fence the Run answers with, and its lease. */
export const GroupMergeClaim = z.strictObject({
  claim: text(80),
  fence: z.number().int().min(0),
  /** Unix seconds when the lease ends. */
  lease_until: z.number().int().min(0),
  job: GroupMergeJob,
});
export type GroupMergeClaim = z.infer<typeof GroupMergeClaim>;

/** The commits and ref a successful merge Run kept in the store. */
const mergeFields = {
  /** The group head the Run started from: the first parent. */
  old_head: sha,
  /** The base commit it merged: the second parent. */
  base_sha: sha,
  /** The merge commit. */
  head_sha: sha,
  ref: text(500),
  /** The result of the profile's checks (opaque to the wire). */
  checks: z
    .array(z.record(z.string(), z.unknown()))
    .max(64)
    .default(() => []),
};

/** The Run's report: the merge commit (ok) or a bounded reason (failed). It names the claim it answers. */
export const GroupMergeResult = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    claim: text(80),
    fence: z.number().int().min(0),
    ...mergeFields,
  }),
  z.strictObject({
    status: z.literal("failed"),
    claim: text(80),
    fence: z.number().int().min(0),
    reason,
  }),
]);
export type GroupMergeResult = z.infer<typeof GroupMergeResult>;

/** A worker's reason for not taking the current merge attempt. */
export const GroupMergeRefused = z.strictObject({
  attempt: z.number().int().min(1).max(GROUP_MERGE_ATTEMPTS),
  reason,
});
export type GroupMergeRefused = z.infer<typeof GroupMergeRefused>;

/** A finished merge the Queue lists to land. */
export const GroupMergeReady = z.strictObject({
  project: text(80),
  group: text(80),
  branch: text(255),
  base: text(255),
  consolidation: z.literal(true).optional(),
  ...mergeFields,
});
export type GroupMergeReady = z.infer<typeof GroupMergeReady>;

/**
 * The Queue's report of a landing: pushed, branch moved, or refused. Each
 * names the merge commit (`head_sha` of the finished merge) it is about, so a
 * late report never changes a newer result.
 */
export const GroupMergeLanding = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("landed"), head_sha: sha }),
  /** The branch moved: nothing was pushed, the Run is repeated and no attempt is counted. */
  z.strictObject({ status: z.literal("stale"), head_sha: sha }),
  /** The result is wrong or the push was refused for another reason: one failed attempt. */
  z.strictObject({ status: z.literal("refused"), head_sha: sha, reason }),
]);
export type GroupMergeLanding = z.infer<typeof GroupMergeLanding>;

/** The Queue's report of a conflict that the between-landings sync found on a made branch. */
export const GroupSyncConflict = z.strictObject({
  repo: text(255),
  base: text(255),
  /** The group branch. */
  branch: text(255),
  /** The group code, when the Queue knows it. */
  group: text(80).optional(),
  paths,
});
export type GroupSyncConflict = z.infer<typeof GroupSyncConflict>;
