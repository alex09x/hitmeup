/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The cross-project ask: a Ticket of project A asks a linked project B for
// work through a Request. This file holds the federated operations with
// their signed acknowledgements, and the API v1 bodies and views. There is no
// Rust reference; the shape follows the delegation envelope
// (delegation.ts). Every shape is one zod schema: the type and the check.
// Titles, texts and messages use the limits and the error texts of the
// Tickets (`` `title` is empty. ``, `` `text` is longer than 16000 characters. ``).
// Exported as the `ask` namespace.

import { z } from "zod";
import { checkBody } from "./limits.ts";
import { TEXT_MAX, TITLE_MAX } from "./shape-limits.ts";
import { isUlid } from "./ulid.ts";
import { RequestState } from "./work.ts";

/** The longest note of a cancelled or refused ask, as the delegation notes. */
export const NOTE_MAX = 500;
/** The longest display name of a person or a project, in characters. */
export const NAME_MAX = 120;
/** The longest idempotency key of a send. */
export const KEY_MAX = 128;
/**
 * What a peer that does not know an event kind answers: its signed-envelope
 * check fails with this text. The sender then tells the end in words it knows.
 */
export const OLD_PEER_REFUSAL = "This is not a signed ask envelope.";
/**
 * The most asks one chain holds (the first ask and the objections that refer
 * back to it). An ask that would make the chain longer is refused.
 */
export const CHAIN_MAX = 10;
/**
 * The rounds of one chain (a question of B's planner and A's answer, or an
 * answer without work and a new ask on the same topic) after which the
 * conversation stops and a person decides.
 */
export const ROUNDS_MAX = 3;

const int = z.number().int();
const pos = int.positive();

/**
 * A text of at most `max` characters (trimmed), with the error texts the
 * Ticket routes give; empty only if `mayBeEmpty`. NUL is never allowed.
 */
export const boundedText = (what: string, max: number, mayBeEmpty: boolean) =>
  z
    .string()
    .transform((s) => s.trim())
    .superRefine((t, ctx) => {
      if (t === "" && !mayBeEmpty) {
        ctx.addIssue({ code: "custom", message: `\`${what}\` is empty.` });
      } else if ([...t].length > max) {
        ctx.addIssue({
          code: "custom",
          message: `\`${what}\` is longer than ${max} characters.`,
        });
      } else if (t.includes("\0")) {
        ctx.addIssue({ code: "custom", message: `\`${what}\` must not contain NUL characters.` });
      }
    });

const title = boundedText("title", TITLE_MAX, false);
const body = boundedText("text", TEXT_MAX, true);
/**
 * A thread message body under the message contract: `checkBody` counts the
 * NFC characters and the original UTF-8 bytes and gives `Body has ...` or
 * `Body is ...`. The original text is checked, then it is trimmed.
 */
const message = z
  .string()
  .superRefine((s, ctx) => {
    if (s.trim() === "") {
      ctx.addIssue({ code: "custom", message: "`body` is empty." });
      return;
    }
    try {
      checkBody(s);
    } catch (e) {
      ctx.addIssue({ code: "custom", message: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (s.includes("\0")) {
      ctx.addIssue({ code: "custom", message: "`body` must not contain NUL characters." });
    }
  })
  .transform((s) => s.trim());
const note = boundedText("note", NOTE_MAX, false);
const reason = boundedText("reason", NOTE_MAX, false);
const name = boundedText("name", NAME_MAX, false);
const id = z.string().refine(isUlid, "Give a valid id.");
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, "Give a full commit id.");
const maybe = <T extends z.ZodType>(t: T) => t.nullable().default(null);
/** The id of the previous ask of a chain; none is null. */
const previous = id.nullish().transform((v) => v ?? null);

/**
 * The chain fields of an offer made by a chain rule (see chain.ts): how deep
 * in a chain the Request is and the name of its source (the group or the
 * Request of the sending project). Optional everywhere, and absent (not null)
 * when there is none, so an ordinary message reads as it did before.
 */
export const ChainOrigin = z.strictObject({
  depth: int.min(1).max(20),
  source: name,
});
export type ChainOrigin = z.infer<typeof ChainOrigin>;

/** A Ticket as the other project sees it: its name and title, nothing else. */
export const TicketRef = z.strictObject({ name, title });
/** A commit that landed for a Ticket of the Request. */
export const Commit = z.strictObject({ title, sha });
/** Who wrote a thread message: the person and the project they write from. */
export const Author = z.strictObject({ name, project: name });

export const Outcome = z.enum(["done", "cancelled", "withdrawn", "link_revoked", "answered"]);
export type Outcome = z.infer<typeof Outcome>;

/** One federated operation of an ask, as the `event` of an envelope. */
export const Event = z.discriminatedUnion("kind", [
  // A -> B: the ask itself; B makes a Request in its Inbox from it.
  z.strictObject({
    kind: z.literal("offer"),
    title,
    text: body,
    ticket: TicketRef,
    asked_by: name,
    project_name: name,
    // The ask this one objects to (same Ticket, same project). Absent, not
    // null, when there is none: a peer from before it refuses an unknown key,
    // so an ordinary offer must stay as it was.
    previous: id.optional(),
    // Set when a chain rule of A sent this ask (A has no Ticket for it).
    chain: ChainOrigin.optional(),
  }),
  // Both ways: one message of the thread. A -> B has no `pos`; B gives the
  // position and sends it back (to A) with it.
  z.strictObject({
    kind: z.literal("message"),
    message: id,
    author: Author,
    body: message,
    pos: maybe(pos),
    // B -> A: true on a question of B's planner (A's coordinator answers it).
    // Absent, not false, on any other message, like `previous` of an offer.
    question: z.literal(true).optional(),
  }),
  // B -> A: the state of B's Request after it moved.
  z.strictObject({ kind: z.literal("state"), state: RequestState }),
  // B -> A: the outcome.
  z.strictObject({
    kind: z.literal("done"),
    commits: z.array(Commit),
    // The result of B's Request (the last word of the agent and its links),
    // for a chain ask. Absent when there is none.
    result: body.optional(),
  }),
  z.strictObject({ kind: z.literal("cancelled"), note: maybe(note) }),
  z.strictObject({ kind: z.literal("withdrawn") }),
  // B -> A: B's planner answered the ask without work; the text is the answer.
  // A peer that does not know this kind refuses the envelope (see `OLD_PEER_REFUSAL`).
  z.strictObject({ kind: z.literal("answered"), text: message }),
  // A -> B: A takes the ask back.
  z.strictObject({ kind: z.literal("withdraw") }),
  // A -> B: the round limit stopped the conversation and a person of A ordered B
  // to do the work: B's planner plans, with no more questions or answers.
  // A peer that does not know this kind refuses the envelope (see `OLD_PEER_REFUSAL`).
  z.strictObject({ kind: z.literal("order") }),
]);
export type Event = z.infer<typeof Event>;

/** The signed envelope of one outbox operation. */
export const Envelope = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  link: z.string().min(1),
  op: pos,
  /** The ask's id, made in A when it was first sent; with the link it is the idempotency key in B. */
  ask: id,
  event: Event,
});
export type Envelope = z.infer<typeof Envelope>;

/** How the peer took an operation. */
export const AckOutcome = z.enum(["applied", "late", "refused"]);

/** The signed answer to one operation: what it was about and how it went. */
export const Ack = z
  .strictObject({
    project: z.string().min(1),
    link: z.string().min(1),
    op: pos,
    ask: id,
    outcome: AckOutcome,
    reason: maybe(reason),
    /** Of a `message`: its position in the thread. */
    pos: maybe(pos),
    /** Of an `offer`: the Request B made. */
    request: maybe(z.strictObject({ id: z.string().min(1), code: z.string().min(1) })),
  })
  .refine((a) => a.outcome !== "refused" || a.reason !== null, {
    message: "A refusal needs a reason.",
    path: ["reason"],
  });
export type Ack = z.infer<typeof Ack>;

// ---- API v1 ----

/** `POST .../tickets/{n}/ask`: send the ask. */
export const SendBody = z.strictObject({
  project: name,
  title,
  text: body.default(""),
  /** The same key means the same ask: a repeated command is not a second ask. */
  idempotency_key: z
    .string()
    .min(1, "`idempotency_key` is empty.")
    .max(KEY_MAX, `\`idempotency_key\` is longer than ${KEY_MAX} characters.`)
    .nullish()
    .transform((v) => v ?? null),
  /** The ask to the same project this one objects to: its thread comes first. */
  previous,
});
export type SendBody = z.infer<typeof SendBody>;

/**
 * The result of a build or fix Run that ends with an ask instead of a change
 * (`ask` of the Run's end): the linked project, and the title and text of a
 * human ask, under the same limits. The ask's id is the Run's, so a repeated
 * end is the same ask.
 */
export const RunAsk = z.strictObject({
  project: name,
  title,
  text: body.default(""),
  previous,
});
export type RunAsk = z.infer<typeof RunAsk>;

/** What a person of A decides when the round limit stopped a chain. */
export const Decision = z.enum(["accept", "work"]);
export type Decision = z.infer<typeof Decision>;

/** `POST .../tickets/{n}/ask/decide`: accept B's answer, or order B to do the work. */
export const DecideBody = z.strictObject({ decision: Decision });
export type DecideBody = z.infer<typeof DecideBody>;

/** `POST .../tickets/{n}/ask/withdraw`: no body to speak of. */
export const WithdrawBody = z.strictObject({});

/** `POST` to the thread, from the Request page, the Ticket page or the CLI. */
export const PostBody = z.strictObject({
  body: message,
  message: maybe(id),
});
export type PostBody = z.infer<typeof PostBody>;

/** One message as both sides show it; `pos` is null while B has not acknowledged it. */
export const ThreadMessage = z.strictObject({
  message: id,
  author: Author,
  body: z.string(),
  pos: maybe(pos),
  at: int.nonnegative(),
});
export type ThreadMessage = z.infer<typeof ThreadMessage>;

/** `GET .../thread`. */
export const ThreadView = z.strictObject({ ask: id, messages: z.array(ThreadMessage) });
export type ThreadView = z.infer<typeof ThreadView>;

/** The ask as the Ticket in A shows it (the wait and its outcome). */
export const AskView = z.strictObject({
  id,
  project: name,
  /** `B/<Request code>` once B has answered the offer. */
  waits_for: maybe(z.string()),
  /** The last state of B's Request A has received. */
  state: maybe(RequestState),
  open: z.boolean(),
  outcome: maybe(Outcome),
  commits: z.array(Commit).default([]),
  note: maybe(z.string()),
  /** The text of B's planner when the outcome is `answered`. */
  answer: maybe(z.string()),
  /** The ask this one objects to. */
  previous: maybe(id),
});
export type AskView = z.infer<typeof AskView>;

/** The origin of a Request in B that came from another project's ask. */
export const OriginView = z.strictObject({
  ask: id,
  project: name,
  ticket: TicketRef,
  asked_by: name,
  /** Set when the link ended and B's answer has nowhere to go. */
  answer_lost: z.boolean().default(false),
  /** Set when a chain rule of the asking project sent the ask. */
  chain: ChainOrigin.optional(),
});
export type OriginView = z.infer<typeof OriginView>;
