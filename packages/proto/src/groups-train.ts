/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release train (no Rust counterpart): the merged groups that wait for one
// common release, and the release that takes them all (one version, one
// CHANGELOG section, one tag, one GitHub Release). These are the wire types
// of the train; the release steps are those of groups-release.ts. Exported
// through the `groups` namespace.

import { z } from "zod";
import { ReleaseStep } from "./groups-release.ts";

/** The states of a train: the release is in work, waits for a person, or is finished. */
export const TrainState = z.enum(["releasing", "waiting_for_person", "done"]);
export type TrainState = z.infer<typeof TrainState>;

/**
 * Why a train is due: `hours` (the hours since the last release passed), `groups` (enough
 * groups wait), `urgent` (a group is marked urgent), `asked` (a person or the lead agent asked).
 */
export const DueReason = z.enum(["hours", "groups", "urgent", "asked"]);
export type DueReason = z.infer<typeof DueReason>;

/** When the next train is due (unix ms) and by which rule; at or before now means due. */
export const TrainDue = z.strictObject({
  at: z.number().int(),
  reason: DueReason,
});
export type TrainDue = z.infer<typeof TrainDue>;

/** A merged group in a train's list of members. */
export const TrainMember = z.strictObject({
  /** The group's code (`g7`). */
  code: z.string().min(1).max(64),
  /** The codes of the group's Requests. */
  requests: z.array(z.string().min(1).max(64)),
});
export type TrainMember = z.infer<typeof TrainMember>;

/** One release train as the server shows it. */
export const Train = z.strictObject({
  id: z.string().min(1).max(64),
  state: TrainState,
  /** The groups it takes along. */
  groups: z.array(TrainMember),
  /** The revision, for `if_rev` of a change. */
  rev: z.number().int().min(1),
  /** The version the release Run reported. */
  version: z.string().min(1).max(200).nullable(),
  /** The tag the release made. */
  tag: z.string().min(1).max(200).nullable(),
  /** The repository (owner/name) the tag is in. */
  repo: z.string().min(1).max(200).nullable(),
  /** The CHANGELOG section the Run wrote: it names every Request of every member group. */
  changelog: z.string().max(100_000).nullable(),
  /** The GitHub Release, once the workflow on the tag succeeded. */
  release_url: z.string().min(1).max(2_000).nullable(),
  /** The release steps the Runs reported as done. */
  steps: z.array(ReleaseStep),
  /** The number of the current (or last) release Run: 0 before the first claim. */
  attempt: z.number().int().min(0),
  /** Why the train started. */
  reason: DueReason,
  /** When the train was due (unix ms). */
  due_at: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
  /** When a release Run claimed it; null while none holds it. */
  started_at: z.number().int().nullable(),
  /** When the release succeeded (the tag is released). */
  released_at: z.number().int().nullable(),
  /** When the GitHub Release was published. */
  published_at: z.number().int().nullable(),
  /** When the release failed and waits for a person. */
  failed_at: z.number().int().nullable(),
  /** Why it waits for a person. */
  end_note: z.string().max(4_000).nullable(),
});
export type Train = z.infer<typeof Train>;

/** The body of a mark of a group as urgent (a hotfix) or not. */
export const UrgentBody = z.strictObject({
  urgent: z.boolean(),
  if_rev: z.number().int().optional(),
});
export type UrgentBody = z.infer<typeof UrgentBody>;
