/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead agent (no Rust reference): when reviews of a Ticket cannot settle
// it, a lead Run reads the whole history of the Ticket and writes one
// decision. This file holds the zod shapes of the lead Run's claim and
// renew, its hand-off, the decision, the end, the person's answer to the
// lead's question, and the lead part of the Ticket view. The Run is
// claimed, renewed and ended like a shape Run (lease, fence, expiry).
// Titles, texts and criteria use the Ticket limits and error texts
// (`` `title` is empty. ``). Exported as the `lead` namespace.

import { z } from "zod";
import { boundedText } from "./ask.ts";
import { Provider } from "./provider.ts";
import { StoredVerdict } from "./review.ts";
import { CRITERIA_MAX, CRITERION_MAX, PLAN_MAX, TEXT_MAX, TITLE_MAX } from "./shape-limits.ts";
import { RequestState, TicketState } from "./work.ts";

/** The most options of the lead's question; the fewest is two. */
export const OPTIONS = { min: 2, max: 5 } as const;
/** The longest question, and the longest option, in characters. */
export const QUESTION_MAX = 240;
export const OPTION_MAX = 150;
/** The longest profile name. */
export const PROFILE_MAX = 120;

const int = z.number().int();
const maybe = <T extends z.ZodType>(t: T) => t.nullable().default(null);

const title = boundedText("title", TITLE_MAX, false);
const text = boundedText("text", TEXT_MAX, true);
const reason = boundedText("reason", TEXT_MAX, false);
const profile = boundedText("profile", PROFILE_MAX, false);
const criteria = z
  .array(boundedText("criterion", CRITERION_MAX, false))
  .min(1, { error: "`criteria` is empty." })
  .max(CRITERIA_MAX, { error: `\`criteria\` has more than ${CRITERIA_MAX} entries.` });

// ---- The lead Run: claim, renew, end ----

/** One repository binding with a profile the machine allowed. */
export const Allowed = z.strictObject({
  repo: z.string(),
  url: z.string(),
  base: z.string(),
  profile: z.string(),
  rev: int,
  sha256: z.string(),
});

/** `POST .../lead-runs/claim`: a runner of the coordinator role asks for a lead Run. */
export const ClaimBody = z.strictObject({
  provider: Provider.nullish(),
  key: z.string().min(1),
  machine: z.string().nullish(),
  allowed: z.array(Allowed).default(() => []),
  contained: z.boolean().default(false),
});
export type ClaimBody = z.infer<typeof ClaimBody>;

/** `POST .../lead-runs/{id}/renew`. */
export const RenewBody = z.strictObject({ fence: int });
export type RenewBody = z.infer<typeof RenewBody>;
/** The answer to a renew: when the lease now ends (ms). */
export const RenewView = z.strictObject({ lease_until: int });
export type RenewView = z.infer<typeof RenewView>;

/** The lead Run as the claim shows it. */
export const RunView = z.strictObject({
  id: z.string(),
  fence: int,
  purpose: z.literal("lead"),
  lease_ms: int,
  lease_remaining_ms: int.nonnegative(),
});
export type RunView = z.infer<typeof RunView>;

// ---- The hand-off ----

/** A Run of the Ticket as the lead reads it: its notes and its verdict. */
export const HandoffRun = z.strictObject({
  id: z.string(),
  purpose: z.enum(["build", "fix", "review"]),
  state: z.string(),
  /** The agent's last words, or why the Run failed. */
  note: maybe(z.string()),
  /** Of a review Run: the verdict per criterion. */
  verdict: maybe(StoredVerdict),
  /** The candidate (a commit) the Run made or judged. */
  candidate: maybe(z.string()),
  at: int.nonnegative(),
});
export type HandoffRun = z.infer<typeof HandoffRun>;

/** What a person wrote on the Ticket: a return with a note, or a comment. */
export const HandoffWord = z.strictObject({
  kind: z.enum(["return", "comment"]),
  author: z.string(),
  text: z.string(),
  at: int.nonnegative(),
});

/** Another Ticket of the Request, with its state. */
export const HandoffTicket = z.strictObject({
  name: z.string(),
  title: z.string(),
  state: TicketState,
});

/** The person's answer to a lead question. */
export const Chosen = z.strictObject({
  option: int.min(1),
  text: maybe(z.string()),
});

/** An earlier lead round: its decision and reason, and the person's answer to its question. */
export const HandoffRound = z.strictObject({
  round: int.min(1),
  kind: z.enum(["rewrite", "split", "replan", "close", "accept", "ask", "failed"]),
  reason: z.string(),
  question: maybe(z.string()),
  options: z.array(z.string()).default(() => []),
  answer: maybe(Chosen),
  at: int.nonnegative(),
});
export type HandoffRound = z.infer<typeof HandoffRound>;

/** What the claim of a lead Run carries. */
export const Handoff = z.strictObject({
  run: RunView,
  /** This round and the most rounds per Ticket (`lead_rounds_max`). */
  round: int.min(1),
  rounds_max: int.min(1),
  /** The model setting `lead_model`; empty: the strongest model. */
  model: z.string().default(""),
  /** Advice on the tools of this install (`agent_tool_hints`); empty: none. */
  agent_tool_hints: z.string().default(""),
  request: z.strictObject({
    name: z.string(),
    code: z.string(),
    state: RequestState.optional(),
    title: z.string(),
    text: z.string(),
    spec: z.string(),
  }),
  ticket: z.strictObject({
    name: z.string(),
    title: z.string(),
    text: z.string(),
    criteria: z.array(z.string()),
    profile: z.string(),
    blocked_by: z.array(z.string()).default(() => []),
    state: TicketState.optional(),
    /** Why the Ticket came to the lead. */
    cause: z.enum([
      "stronger_failed",
      "no_stronger",
      "cannot_check",
      "failed_builds",
      "review_cap",
    ]),
    note: z.string().nullable().optional(),
    /** The candidate now in Review, if any: the lead's `accept` names it. */
    candidate: maybe(z.string()),
  }),
  runs: z.array(HandoffRun),
  words: z.array(HandoffWord).default(() => []),
  tickets: z.array(HandoffTicket).default(() => []),
  earlier: z.array(HandoffRound).default(() => []),
  /**
   * What a repeat request needs: the candidate's ref and head commit and the
   * Ticket's profile (its check commands). None when the Ticket has no kept candidate.
   */
  repeat: maybe(
    z.strictObject({
      ref: z.string(),
      head_sha: z.string(),
      profile: z.record(z.string(), z.unknown()),
    }),
  ),
  /** A pinned read-only copy of the repository is made at this commit of main. */
  repo: z.strictObject({
    name: z.string(),
    url: z.string(),
    base: z.string(),
    base_sha: z.string(),
  }),
});
export type Handoff = z.infer<typeof Handoff>;

// ---- The decision ----

/** A Ticket the lead writes: a rewrite, or one of a split. */
const newTicket = {
  title,
  text,
  criteria,
  profile,
};

/** One new Ticket of a split; `blocked_by` numbers its siblings from 1. */
export const SplitTicket = z.strictObject({
  ...newTicket,
  blocked_by: z.array(int.min(1)).default(() => []),
});
export type SplitTicket = z.infer<typeof SplitTicket>;

const splitError = (ts: readonly SplitTicket[]): string | undefined => {
  for (const [i, t] of ts.entries()) {
    if (t.blocked_by.some((n) => n > ts.length || n === i + 1)) {
      return "`blocked_by` names a Ticket outside the split or the Ticket itself.";
    }
  }
  return undefined;
};

/** The lead's decision: exactly one, each with a reason. */
export const Decision = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("rewrite"), reason, ...newTicket }),
  z.strictObject({
    kind: z.literal("split"),
    reason,
    tickets: z
      .array(SplitTicket)
      .min(2, { error: "A split needs at least two Tickets." })
      .max(PLAN_MAX, { error: `A split has at most ${PLAN_MAX} Tickets.` })
      .superRefine((ts, ctx) => {
        const e = splitError(ts);
        if (e) ctx.addIssue({ code: "custom", message: e });
      }),
  }),
  z.strictObject({ kind: z.literal("replan"), reason }),
  z
    .strictObject({
      kind: z.literal("close"),
      reason,
      /** Cancelled: not needed. Superseded: replaced by `replaced_by`. */
      outcome: z.enum(["cancelled", "superseded"]),
      /** The name of the Ticket that replaces this one. */
      replaced_by: maybe(boundedText("replaced_by", TITLE_MAX, false)),
    })
    .superRefine((d, ctx) => {
      if (d.outcome === "superseded" && d.replaced_by === null) {
        ctx.addIssue({
          code: "custom",
          path: ["replaced_by"],
          message: "A superseded Ticket needs the Ticket that replaces it.",
        });
      } else if (d.outcome === "cancelled" && d.replaced_by !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["replaced_by"],
          message: "A cancelled Ticket has no replacing Ticket.",
        });
      }
    }),
  z.strictObject({
    kind: z.literal("accept"),
    reason,
    /** The candidate the lead saw; the server refuses when it is no longer the current one. */
    candidate: boundedText("candidate", 128, false),
  }),
  z
    .strictObject({
      kind: z.literal("ask"),
      reason,
      question: boundedText("question", QUESTION_MAX, false),
      options: z
        .array(boundedText("option", OPTION_MAX, false))
        .min(OPTIONS.min, { error: "Give two to five options." })
        .max(OPTIONS.max, { error: "Give two to five options." }),
      /** The recommended option, from 1. */
      recommended: int.min(1, { error: "`recommended` starts at 1." }),
    })
    .superRefine((d, ctx) => {
      if (d.recommended > d.options.length) {
        ctx.addIssue({
          code: "custom",
          path: ["recommended"],
          message: "`recommended` is not one of the options.",
        });
      }
    }),
]);
export type Decision = z.infer<typeof Decision>;
/** The kinds of decision. */
export type DecisionKind = Decision["kind"];

/** `POST .../lead-runs/{id}/end`: one decision, or a failure. */
export const EndBody = z
  .strictObject({
    fence: int,
    key: z.string().min(1),
    decision: Decision.nullish(),
    failed: z.string().nullish(),
    /** The Run's report from its machine. */
    report: z.string().nullish(),
  })
  .refine((b) => (b.decision != null) !== (b.failed != null), {
    message: "Give one decision or a failure, not both and not neither.",
    path: ["decision"],
  });
export type EndBody = z.infer<typeof EndBody>;

/** `POST .../tickets/{n}/lead/answer`: the person's chosen option, and optional words. */
export const AnswerBody = z.strictObject({
  option: int.min(1, { error: "`option` starts at 1." }),
  text: boundedText("text", TEXT_MAX, true).nullish(),
});
export type AnswerBody = z.infer<typeof AnswerBody>;

// ---- The Ticket view ----

/** The question the lead left for a person. */
export const OpenQuestion = z.strictObject({
  question: z.string(),
  options: z.array(z.string()),
  recommended: int.min(1),
  asked_at: int.nonnegative(),
});
export type OpenQuestion = z.infer<typeof OpenQuestion>;

/** The lead part of the Ticket view of API v1. */
export const TicketLead = z.strictObject({
  rounds_used: int.nonnegative(),
  rounds_max: int.min(1),
  /** The latest decision: its kind and reason; null before the first. */
  latest: maybe(
    z.strictObject({
      round: int.min(1),
      kind: HandoffRound.shape.kind,
      reason: z.string(),
      at: int.nonnegative(),
    }),
  ),
  question: maybe(OpenQuestion),
});
export type TicketLead = z.infer<typeof TicketLead>;
