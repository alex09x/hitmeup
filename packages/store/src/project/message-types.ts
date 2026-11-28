/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rows of messages (hitmeup-store project/messages.rs types).

/** A stored message. */
export interface Message {
  id: string;
  seq: number;
  /** `group` or `dm`. */
  chat_kind: string;
  /** Group id (`all` for the built-in group) or DM thread id. */
  chat_id: string;
  /** Thread root id (the message's own id for a root). */
  thread_id: string;
  reply_to: string | null;
  sender_id: string;
  /** `text` or `event`. */
  kind: string;
  /** Null once deleted or gone by retention. */
  body: string | null;
  /** Addresses as written (JSON). */
  selectors: string;
  /** References (JSON), if any. */
  refs: string | null;
  /** Reply-chain depth. */
  hops: number;
  /** `urgent`, `normal` or `low`. */
  priority: string;
  /** The sender's lifetime for it (ttl), unix ms. */
  expires_at: number | null;
  /** Delivery deadline, unix ms. */
  deliver_by: number | null;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
  deleted_by: string | null;
  /** The agent session that sent it, if an agent did. */
  session_id: string | null;
}

export const MESSAGE_COLS =
  "id, seq, chat_kind, chat_id, thread_id, reply_to, sender_id, kind, body, " +
  "selectors, refs, hops, priority, expires_at, deliver_by, created_at, " +
  "edited_at, deleted_at, deleted_by, session_id";

/** One recipient of a message. */
export interface Recipient {
  principal_id: string;
  /** `wake` or `passive`. */
  attention: string;
  /** Why it wakes (`mentioned`, `role`, `dm`, `reply`, `notify`, `announcement`). */
  reason: string | null;
}

/** One mention and the principals it resolved to at send time. */
export interface Mention {
  /** `principal`, `role`, `selector` or `all`. */
  kind: string;
  /** Principal id, role name, selector as written, or `all`. */
  target: string;
  /** Resolved principal ids. */
  resolved: string[];
}

/** A message's attachment as stored. */
export interface Attachment {
  name: string;
  sha256: string;
  size: number;
  mime: string | null;
  /** Set when the attachment expired (or its message was deleted). */
  expired_at: number | null;
}
