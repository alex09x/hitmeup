/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The entries of the outbox and their states (the types of
// crates/hitmeup-desktop-core/src/outbox.rs and outbox_send.rs), in the
// JSON the Rust desktop keeps, so a file it left is read as it is.

import { z } from "zod";

/**
 * How long after its first try an entry may be tried again on its own (the
 * server keeps a key 24 h; an hour is left for clock skew).
 */
export const AUTO_RETRY_MS = 23 * 3_600_000;

/** Where an entry is. */
export const State = z.discriminatedUnion("state", [
  /** Not settled: tried `attempts` times, next at `next_at` (ms). */
  z.object({
    state: z.literal("waiting"),
    attempts: z.number().int().min(0),
    next_at: z.number().int(),
    last_error: z.string().optional(),
  }),
  /** The server accepted it as `message_id` at `at` (ms). */
  z.object({ state: z.literal("sent"), message_id: z.string(), at: z.number().int() }),
  /**
   * The server took it as proposal `proposal_id` at `at` (ms) to a chat
   * another project keeps; that owner decides. The local queue moves on.
   */
  z.object({ state: z.literal("proposed"), proposal_id: z.string(), at: z.number().int() }),
  /**
   * The server refused its first try (`code`: its error code), so nothing is
   * on the server under its key. A refusal after an earlier unanswered try
   * is `uncertain` instead.
   */
  z.object({ state: z.literal("failed"), code: z.string(), why: z.string() }),
  /**
   * Tried, with no answer to trust (`why`), since `at` (ms): it may have been
   * sent. Not tried again on its own; it keeps its chat's order until
   * `released` (stopped or resent by the person).
   */
  z.object({
    state: z.literal("uncertain"),
    why: z.string(),
    at: z.number().int(),
    released: z.boolean(),
  }),
]);
export type State = z.infer<typeof State>;

/** A message on this device. */
export const Entry = z.object({
  /** Local id, also its `Idempotency-Key` on every try. */
  id: z.string(),
  /** The project it goes to: its id, canonical (the order is per project). */
  project: z.string(),
  /** The send request as the API takes it (`chat`, `body`, …), unchanged. */
  request: z.unknown(),
  /** The order key of its chat (`route`). */
  route: z.string(),
  /** When it was written (ms). */
  created_at: z.number().int(),
  /** When it first went out (ms), saved before the request; null: never. */
  first_try_at: z.number().int().nullable().default(null),
  /** Where it is. */
  state: State,
});
export type Entry = z.infer<typeof Entry>;

export const Entries = z.array(Entry);

/** A fresh waiting state, due at `now`. */
export const waiting = (now: number): State => ({ state: "waiting", attempts: 0, next_at: now });

/** Whether `e` holds the later entries of its chat now. */
export const holds = (e: Entry) =>
  e.state.state === "waiting" || (e.state.state === "uncertain" && !e.state.released);

/**
 * One try taken from the outbox: post it with its key, then settle it. The
 * outbox is free meanwhile (a new message is kept at once), and the entry is
 * busy: not tried again, its chat held.
 */
export interface Try {
  /** The entry, also the `Idempotency-Key`. */
  id: string;
  project: string;
  request: unknown;
  /** Its try number. */
  tries: number;
}

/** What a flush did. */
export interface Flushed {
  /** Accepted by the server now. */
  sent: number;
  /** Taken as proposals now. */
  proposed: number;
  /** Still waiting (not due, held behind its chat, or to try again). */
  waiting: number;
  /** Refused for good now. */
  failed: number;
  /** Uncertain now (no answer to trust within the key's memory). */
  uncertain: number;
}

/** The server's answer to one try: its body, or what was thrown. */
export type Answer = { ok: true; value: unknown } | { ok: false; error: unknown };

/** What sends one message: the client, or a test's script. */
export interface Sender {
  /** `POST` `request` to `project`'s messages with `Idempotency-Key: key`. */
  post(project: string, request: unknown, key: string): Promise<unknown>;
}
