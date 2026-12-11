/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a group (no Rust counterpart): the wire shapes between the Queue,
// the review agent and the server. The Queue reads Git and GitHub, the agent
// reviews, the server keeps where the group stands. Every report names the
// head of the group branch it is about, so a report that comes twice, or late,
// changes nothing. Exported through the `groups` namespace.

import { z } from "zod";

const sha = z.string().regex(/^[0-9a-f]{40,64}$/);
const path = z.string().min(1).max(1_000);

/** The most bytes of the group's diff the review is given (the rest is cut, and the prompt says so). */
export const MAX_REVIEW_DIFF = 400 * 1024;
/** The most findings one review may report. */
export const MAX_FINDINGS = 50;

/** One Ticket's landed changes in the group branch: the files its landing commits touched. */
export const LandedTicket = z.strictObject({
  /** The Ticket's name, `request#n`. */
  ticket: z.string().min(1).max(200),
  files: z.array(path).max(5_000),
});
export type LandedTicket = z.infer<typeof LandedTicket>;

/** What the Queue reports of a group at a step of its end. */
export const EndReport = z.discriminatedUnion("kind", [
  /** The group branch's head, the whole diff against the base, and the files of each landed Ticket. */
  z.strictObject({
    kind: z.literal("diff"),
    head: sha,
    diff: z.string().max(MAX_REVIEW_DIFF + 1_024),
    tickets: z.array(LandedTicket).max(500),
    oversized_at_base: z.array(path).max(5_000).optional(),
  }),
  /** The group's one PR is open for `head` (the reviewed one). */
  z.strictObject({
    kind: z.literal("pr"),
    head: sha,
    number: z.number().int().positive(),
    url: z.string().min(1).max(500),
  }),
  z.strictObject({ kind: z.literal("ci_green"), head: sha }),
  /** A failing check; `files` are the paths its output names, when it names any. */
  z.strictObject({
    kind: z.literal("ci_red"),
    head: sha,
    why: z.string().min(1).max(2_000),
    files: z.array(path).max(200).default([]),
  }),
  z.strictObject({ kind: z.literal("merged"), sha }),
  /** The group cannot go on without a person (its PR no longer targets the base); nothing is merged or closed. */
  z.strictObject({ kind: z.literal("stopped"), why: z.string().min(1).max(500) }),
  z.strictObject({ kind: z.literal("issue_closed"), number: z.number().int().positive() }),
]);
export type EndReport = z.infer<typeof EndReport>;

const GroupObservation = z.strictObject({
  file: path.optional(),
  why: z.string().trim().min(1).max(2_000),
});

/** The review agent's verdict on the group's whole diff. */
export const ReviewVerdict = z.strictObject({
  head: sha,
  pass: z.boolean(),
  findings: z
    .array(
      z.strictObject({
        /** The file the finding is about, when it is about one. */
        file: path.optional(),
        why: z.string().trim().min(1).max(2_000),
      }),
    )
    .max(MAX_FINDINGS)
    .default([]),
  observations: z.array(GroupObservation).max(MAX_FINDINGS).optional(),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;
