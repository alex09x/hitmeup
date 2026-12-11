/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead part of the Ticket view (no Rust counterpart): the lead rounds
// used, the latest decision with its reason, and the question the lead left
// for a person with its options and the recommended one.

import { lead } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { workLeadOf } from "@hitmeup/store/src/project/lead-answer.ts";

/** The lead part of Ticket `id`, in the shape of `lead.TicketLead`. */
export function leadView(db: ProjectDb, id: string): lead.TicketLead {
  const of = workLeadOf(db, id);
  if (of === null) return { rounds_used: 0, rounds_max: 1, latest: null, question: null };
  const last = of.rounds.at(-1);
  const kinds = new Set<string>(lead.HandoffRound.shape.kind.options);
  return {
    rounds_used: of.used,
    rounds_max: of.max,
    latest:
      last === undefined || !kinds.has(last.kind)
        ? null
        : {
            round: last.round,
            kind: last.kind as lead.HandoffRound["kind"],
            reason: last.reason,
            at: last.at,
          },
    question:
      of.question === null
        ? null
        : {
            question: of.question.question,
            options: of.question.options,
            recommended: of.question.recommended,
            asked_at: of.question.asked_at,
          },
  };
}
