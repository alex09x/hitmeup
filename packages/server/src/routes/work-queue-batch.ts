/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The batch part of `POST …/queue/claim` (the merge train, no Rust
// counterpart): the lines of the entries a batch claim may take with its
// first one, and the reply `{entry, batch}`.

import type { Limits } from "@hitmeup/proto";
import { type Entry, intent } from "@hitmeup/store/src/project/queue.ts";
import {
  type BatchAsk,
  type Claimed,
  queueBatchCandidates,
} from "@hitmeup/store/src/project/queue-claim-batch.ts";
import { type Post, workTicketById } from "@hitmeup/store/src/project/work.ts";
import type { InProject } from "../projects.ts";
import { ticket } from "../work/core.ts";
import { post } from "../work/queue.ts";

/**
 * What a claim that asked for a batch hands the store: a line for each entry it may take with
 * `peek` (the entry the claim takes first), in order, until the batch has no more room. An entry
 * in checking or waiting gets one only when the caller may act on it (`may`) and sees its
 * Ticket; an entry with a landing intent always gets one. An entry without one is not taken.
 */
export function batchAsk(
  ip: InProject,
  peek: Entry | null,
  limits: Limits,
  now: number,
  may: (q: Entry) => boolean,
): BatchAsk {
  const posts = new Map<number, Post>();
  if (peek === null) return { posts };
  const { entries, room } = queueBatchCandidates(ip.db, peek);
  for (const q of entries) {
    if (posts.size >= room) break;
    const t = workTicketById(ip.db, q.ticket);
    if (t === null) continue;
    if (!intent(q)) {
      if (!may(q)) continue;
      try {
        ticket(ip, t.request_id, t.n);
      } catch {
        continue;
      }
    }
    const line = post(ip, t, t.thread_id, limits, now);
    if (line !== null) posts.set(q.id, line);
  }
  return { posts };
}

type Handoff = Record<string, unknown>;

/** The reply of a claim that holds nothing (`why`: the reason, when there is one); `batch` is empty. */
export const noEntry = (why?: string) => ({
  entry: null,
  batch: [],
  ...(why === undefined ? {} : { why }),
});

/**
 * The claim's reply: the first entry it holds in `entry` and the rest of its batch in `batch`,
 * in landing order, each as its hand-off (`batch` is empty for a single entry or none).
 */
export function claimReply(
  got: Claimed | null,
  handoff: (q: Entry) => Handoff | null,
): { entry: Handoff | null; batch: Handoff[] } {
  const all = got === null ? [] : [got.entry, ...got.batch].map(handoff);
  const [first, ...rest] = all.filter((h): h is Handoff => h !== null);
  return first === undefined ? noEntry() : { entry: first, batch: rest };
}
