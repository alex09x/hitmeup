/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The shapes of the group merge Run's state (request-groups-merge.ts).

export type MergeState = "idle" | "wanted" | "running" | "ready" | "failed";

/** A conflict of the base with a group branch: the branch, the base branch and the paths. */
export interface MergeConflict {
  branch: string;
  base: string;
  paths: string[];
}

/** The kept merge commit of a Run that succeeded. */
export interface MergeResult {
  old_head: string;
  base_sha: string;
  head_sha: string;
  ref: string;
  checks: Record<string, unknown>[];
}

/** A wanted merge a lane may claim. */
export interface WantedMerge extends MergeConflict {
  consolidation?: true;
  code: string;
  /** The repository binding of the group. */
  repo: string;
  /** The failed attempts so far plus one. */
  attempt: number;
  /** The check profile of the group's Tickets, else one of its repository; null when none. */
  profile: string | null;
}

/** A finished merge the Queue lands. */
export interface ReadyMerge extends MergeResult {
  consolidation?: true;
  code: string;
  branch: string;
  base: string;
}

/** What a call did: false when it was a repeat or stale and changed nothing; the merge's state after. */
export interface MergeApplied {
  applied: boolean;
  state: MergeState;
  /** The codes of the groups whose merge turned `failed` in this call (each told to the lead once). */
  failed: string[];
}

/** A claim the lane holds. */
export interface MergeClaim extends MergeApplied {
  claim?: { claim: string; fence: number; lease_until: number; job: WantedMerge };
}
