/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Message size limits and body checks (crates/hitmeup-proto/src/limits.rs).

import { ApiError } from "./error.ts";
import { TEXT_MAX } from "./shape-limits.ts";

/** The longest message body, in characters: as long as a Ticket's text. */
export const BODY_CHARS = TEXT_MAX;
/** The most UTF-8 bytes of a body: four for each of its characters. */
export const BODY_BYTES = 4 * BODY_CHARS;
/**
 * The largest request that carries one message. JSON may write a byte of
 * the body as six (`\u0000`), and the rest of the envelope needs room.
 */
export const ENVELOPE_BYTES = 512 * 1024;

/** Protocol limits. */
export interface Limits {
  /** Max Unicode scalar values of the NFC form. */
  bodyChars: number;
  /** Max UTF-8 bytes of the original body. */
  bodyBytes: number;
  /** Max envelope size in bytes. */
  envelopeBytes: number;
  /** Max recipients per message. */
  fanout: number;
  /** Max agent messages per 10 minutes. */
  agentMessagesPer10m: number;
  /** Max hops in a reply chain. */
  maxHops: number;
  /** Max active (`wake`, not yet acked) deliveries per recipient. */
  inboxWake: number;
  /** Extra active slots per recipient that only `urgent` messages use. */
  inboxUrgentReserve: number;
  /** Max bytes of one attachment (uncompressed). */
  attachmentBytes: number;
  /** Max attachments per message. */
  attachmentsPerMessage: number;
  /** Max stored bytes per project: sealed blobs plus open reservations. */
  projectStorage: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  bodyChars: BODY_CHARS,
  bodyBytes: BODY_BYTES,
  envelopeBytes: ENVELOPE_BYTES,
  fanout: 1000,
  agentMessagesPer10m: 60,
  maxHops: 8,
  inboxWake: 10_000,
  inboxUrgentReserve: 1_000,
  attachmentBytes: 50 * 1024 * 1024,
  attachmentsPerMessage: 10,
  projectStorage: 10 * 1024 * 1024 * 1024,
});

const encoder = new TextEncoder();

/** Throw `limits.body_too_long` when `body` is over the limits. */
export function checkBody(body: string, limits: Limits = DEFAULT_LIMITS): void {
  const chars = [...body.normalize("NFC")].length;
  if (chars > limits.bodyChars) {
    throw ApiError.bodyTooLong(`Body has ${chars} characters; the limit is ${limits.bodyChars}.`);
  }
  const bytes = encoder.encode(body).length;
  if (bytes > limits.bodyBytes) {
    throw ApiError.bodyTooLong(`Body is ${bytes} bytes; the limit is ${limits.bodyBytes}.`);
  }
}
