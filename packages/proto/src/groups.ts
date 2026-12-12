/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups of Requests (no Rust counterpart): which Requests are done together,
// the reason of each decision, and where a group stands. Exported as the
// `groups` namespace. A group is `proposed` or `approved` until work on it
// starts; from `working` on it is in work and its Requests do not change.

import { z } from "zod";

export * from "./groups-end.ts";
export * from "./groups-release.ts";

/** The states of a group, in the order a group goes through them. */
export const GroupState = z.enum([
  "proposed",
  "approved",
  "working",
  "group_review",
  "full_test",
  "merging",
  "releasing",
  "done",
  "waiting_for_person",
]);
export type GroupState = z.infer<typeof GroupState>;

/** Whether work on a group has started (its Requests may not change any more). */
export const inWork = (s: GroupState): boolean => s !== "proposed" && s !== "approved";

/**
 * Whether a group in state `s` takes new Requests: before work on it starts, and
 * while it is `working`. From `group_review` on its Requests are fixed.
 */
export const takesRequests = (s: GroupState): boolean =>
  s === "proposed" || s === "approved" || s === "working";

/**
 * The form of a group's branch, `hmu/group/g<N>` or, when the remote already held a branch of
 * that name made by someone else, `hmu/group/<project id>-g<N>`: the Queue lands the group's
 * Tickets on it.
 */
export const GROUP_BRANCH = /^hmu\/group\/(?:[0-9a-z]{26}-)?g[1-9][0-9]*$/;

/** The branch of the group with code `code` (`g1`). */
export const branchOf = (code: string): string => `hmu/group/${code.toLowerCase()}`;

/** The branch of group `code` under a name no other project can hold: it carries the project id. */
export const ownedBranchOf = (project: string, code: string): string =>
  `hmu/group/${project.toLowerCase()}-${code.toLowerCase()}`;

/** Whether `branch` is group `code`'s plain branch or one named after a project (`ownedBranchOf`). */
export const ownBranch = (code: string, branch: string): boolean =>
  GROUP_BRANCH.test(branch) &&
  (branch === branchOf(code) || branch.endsWith(`-${code.toLowerCase()}`));

/** The most Requests one decision may name for one group (the setting's own limit is lower or equal). */
export const MAX_GROUP_REQUESTS = 50;
/** The most groups one decision may make. */
export const MAX_DECISION_GROUPS = 200;

const reason = z.string().trim().min(1).max(2_000);
const key = z.string().min(1).max(64);

/** One group of a decision: its Requests (ids or codes, in order) and why they belong together. */
export const DecisionGroup = z.strictObject({
  requests: z.array(key).min(1).max(MAX_GROUP_REQUESTS),
  reason,
});
export type DecisionGroup = z.infer<typeof DecisionGroup>;

/**
 * One entry of the grouper's answer: a new group, or (with `join`, the code of an
 * open group) Requests that join that group. The reason says why they fit.
 */
export const GrouperGroup = DecisionGroup.extend({ join: key.optional() });
export type GrouperGroup = z.infer<typeof GrouperGroup>;

/** A join the fallback is told of: a waiting Request (code) joins an open group, with a reason. */
export const FallbackJoin = z.strictObject({ request: key, group: key, reason });
export type FallbackJoin = z.infer<typeof FallbackJoin>;

/** The body of `POST …/groups`: the groups a decision makes (a group of one Request goes alone). */
export const Decision = z.strictObject({
  /** The poll (intake batch) the Requests come from, when they do. */
  batch: key.optional(),
  groups: z.array(DecisionGroup).min(1).max(MAX_DECISION_GROUPS),
});
export type Decision = z.infer<typeof Decision>;

/** The body of a move of a Request to another group. */
export const MoveBody = z.strictObject({
  /** The group it goes to (id or code). */
  to: key,
  reason: reason.optional(),
  if_rev: z.number().int().optional(),
});
export type MoveBody = z.infer<typeof MoveBody>;

/** Merge the group named in the route into this surviving group. */
export const MergeBody = z.strictObject({ to: key });

/** The body of a take-out of a Request into a group of its own. */
export const TakeOutBody = z.strictObject({
  reason: reason.optional(),
  if_rev: z.number().int().optional(),
});
export type TakeOutBody = z.infer<typeof TakeOutBody>;

/** The body of an approval. */
export const ApproveBody = z.strictObject({ if_rev: z.number().int().optional() });
export type ApproveBody = z.infer<typeof ApproveBody>;
