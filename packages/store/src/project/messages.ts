/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending messages (hitmeup-store project/messages.rs). Sending writes the
// event, the message, its mentions (with their frozen resolution) and one
// delivery per recipient in ONE transaction; the event's seq is the
// message's seq. The reads and DM threads are in message-reads.ts.

import type { Database } from "bun:sqlite";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { lookup, type Once, type OpRecord, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import { answerTx, openTx } from "./collections.ts";
import { event } from "./events.ts";
import { canReadSql, fileLiveSql, liveSql } from "./expiry.ts";
import { type Authority, authorityOp, checkTx, dmLinkTx, recordTx } from "./fed-authority.ts";
import { reachedTx, revTx } from "./group-directory.ts";
import { onEvent } from "./group-log.ts";
import { now as clockNow, type ProjectDb } from "./index.ts";
import { takeTx, threadAffinity } from "./leases.ts";
import type { Mention, Recipient } from "./message-types.ts";
import { rateTx } from "./proposals.ts";
import { isReplicaTx } from "./replica.ts";
import { projectRetentionTx, type Retention } from "./retention.ts";

/** Capacity checks applied when sending. */
export interface SendLimits {
  /** Max recipients. */
  fanout: number;
  /** Max active wake deliveries per recipient. */
  inbox_wake: number;
  /** Extra slots only `urgent` messages may use. */
  urgent_reserve: number;
  /** Max messages of the sender in RATE_WINDOW_MS (agents, services); null for none. */
  sender_rate: number | null;
}

/** No limits: fixtures and tools. */
export const UNLIMITED: SendLimits = {
  fanout: Number.MAX_SAFE_INTEGER,
  inbox_wake: Number.MAX_SAFE_INTEGER,
  urgent_reserve: 0,
  sender_rate: null,
};

/** A file to attach: its shown name and content. */
export interface NewAttachment {
  /** File name as shown (no path). */
  name: string;
  /** SHA-256 of the content (a ready blob). */
  sha256: string;
  /**
   * What gives the sender this content, re-checked in the send's
   * transaction: null its own upload, an id a message it can read that
   * attaches it.
   */
  source: string | null;
}

/** A message to store. */
export interface NewMessage {
  id: string;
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
  body: string;
  /** Addresses as written (JSON). */
  selectors: string;
  refs: string | null;
  hops: number;
  priority: string;
  deliver_by: number | null;
  created_at: number;
  /** The agent session that sent it, if an agent did. */
  session_id: string | null;
  attachments: NewAttachment[];
  /** The sender's lifetime for it (ttl). */
  expires_at: number | null;
  /** `ask --collect`: answers are collected until then. */
  collect_until: number | null;
  /** Remote members of a shared group it addresses: frozen in its log entry. */
  remote_targets: Recipient[];
  /**
   * For a shared group: the directory revision its fan-out was resolved
   * against; the send is refused (`directory_changed`) if it changed since.
   */
  directory: string | null;
  /** A linked member's post: what allows it, checked again inside the send. */
  authority: Authority | null;
}

/**
 * Whether `recipient`'s active inbox already holds `slots` wakes at `at`, not
 * counting message `exclude`: pending, delivered or read, not retired; gone
 * messages (ttl, retention) hold no slot.
 */
export function inboxFullTx(
  c: Database,
  recipient: string,
  slots: number,
  at: number,
  exclude: string | null,
): boolean {
  const ex = exclude ?? "";
  // The plain count first (indexed, cheap); only an inbox that looks full is
  // counted again without gone messages.
  const plain =
    c
      .query<{ n: number }, [string, string]>(
        `SELECT COUNT(*) AS n FROM deliveries WHERE recipient_id=?1 AND attention='wake'
           AND state IN ('pending','delivered','read') AND retired_at IS NULL AND message_id <> ?2`,
      )
      .get(recipient, ex)?.n ?? 0;
  if (plain < slots) return false;
  const retention = projectRetentionTx(c);
  const active =
    c
      .query<{ n: number }, [string, number, number | null, string]>(
        `SELECT COUNT(*) AS n FROM deliveries d JOIN messages lm ON lm.id = d.message_id
             WHERE d.recipient_id=?1 AND d.attention='wake' AND d.message_id <> ?4
               AND d.state IN ('pending','delivered','read') AND d.retired_at IS NULL AND ${liveSql("lm", "?2", "?3")}`,
      )
      .get(recipient, at, retention.messages, ex)?.n ?? 0;
  return active >= slots;
}

/**
 * Whether `sender` still has the access `a.source` names: its own upload, or
 * a source message whose file is still readable and which it may still read.
 */
function sourceHolds(
  c: Database,
  a: NewAttachment,
  sender: string,
  now: number,
  r: Retention,
): boolean {
  if (a.source === null) {
    return (
      c
        .query("SELECT 1 FROM blob_access WHERE sha256=?1 AND principal_id=?2")
        .get(a.sha256, sender) !== null
    );
  }
  return (
    c
      .query(
        `SELECT 1 FROM messages m JOIN attachments a ON a.message_id = m.id
                   WHERE m.id=?1 AND a.sha256=?2 AND ${fileLiveSql("a", "m", "?4", "?5", "?6")} AND ${canReadSql("m", "?3")}`,
      )
      .get(a.source, a.sha256, sender, now, r.messages, r.attachments) !== null
  );
}

/**
 * Store a message, checking inside the SAME transaction an `Idempotency-Key`
 * record (a replay returns the stored reply), the fan-out limit, and each
 * woken recipient's active inbox. `render(seq)` builds the reply stored with
 * the key; it must be pure. An error or an empty reply rolls it all back.
 */
export function sendMessageOnce(
  db: ProjectDb,
  m: NewMessage,
  mentions: readonly Mention[],
  recipients: readonly Recipient[],
  limits: SendLimits,
  op: OpRecord | null,
  render: (seq: number) => string,
): Once<number> {
  return write(db, (c) =>
    immediate(c, (tx): Once<number> => {
      if (op !== null) {
        const replayed = lookup(tx, op, m.created_at);
        if (replayed !== null) return { replayed };
      }
      const seq = writeTx(db, tx, m, mentions, recipients, limits);
      if (op !== null) {
        const response = render(seq);
        if (response === "") {
          throw new StoreError({ kind: "invalid", message: "empty reply for an Idempotency-Key" });
        }
        record(tx, { ...op, response });
      }
      return { done: seq };
    }),
  );
}

/** Store a message with its mentions and deliveries; its seq. No limits, no key. */
export function sendMessage(
  db: ProjectDb,
  m: NewMessage,
  mentions: readonly Mention[],
  recipients: readonly Recipient[],
): number {
  const r = sendMessageOnce(db, m, mentions, recipients, UNLIMITED, null, () => "");
  if ("replayed" in r) throw new StoreError({ kind: "invalid", message: "replay without a key" });
  return r.done;
}

/**
 * Write message `m` with its mentions and deliveries inside the caller's
 * transaction, with every check of a send; its seq. For a write that must
 * commit together with something else.
 */
export function writeTx(
  db: ProjectDb,
  tx: Database,
  m: NewMessage,
  mentions: readonly Mention[],
  recipients: readonly Recipient[],
  limits: SendLimits,
): number {
  // The policy as of this transaction: capacity and source checks use it.
  const retention = projectRetentionTx(tx);
  // Liveness by this database's clock once the transaction holds the writer.
  if (m.authority !== null) checkTx(tx, m.authority, m, clockNow(db));
  dmLinkTx(tx, m);
  if (m.directory !== null && revTx(tx, m.chat_id) !== m.directory) {
    throw new StoreError({ kind: "directory_changed" });
  }
  // The whole audience counts: local deliveries and the remote targets.
  if (recipients.length + m.remote_targets.length > limits.fanout) {
    throw new StoreError({ kind: "fanout_exceeded", limit: limits.fanout });
  }
  // One counter for the sender's messages and its proposals.
  if (limits.sender_rate !== null) rateTx(tx, m.sender_id, limits.sender_rate, m.created_at);
  // An agent recipient reads a group through its owner's seat: an owner who
  // left since the resolution changes no directory, so it is checked here.
  if (m.chat_kind === "group") {
    for (const r of recipients) {
      if (!reachedTx(tx, m.chat_id, r.principal_id))
        throw new StoreError({ kind: "directory_changed" });
    }
  }
  const slots =
    m.priority === "urgent" ? limits.inbox_wake + limits.urgent_reserve : limits.inbox_wake;
  for (const r of recipients.filter((r) => r.attention === "wake")) {
    if (inboxFullTx(tx, r.principal_id, slots, m.created_at, null)) {
      throw new StoreError({ kind: "inbox_full", recipient: r.principal_id });
    }
  }
  // A replica shows another project's group: its messages come from the
  // owner's log only.
  if (m.chat_kind === "group" && isReplicaTx(tx, m.chat_id)) {
    throw new StoreError({ kind: "replica_read_only" });
  }
  const audience = `${m.chat_kind}:${m.chat_id}`;
  const seq = event(
    tx,
    "message.created",
    m.id,
    audience,
    `{"message_id":"${m.id}"}`,
    m.created_at,
  );
  tx.query(
    `INSERT INTO messages(id, seq, chat_kind, chat_id, thread_id, reply_to, sender_id, kind,
                   body, selectors, refs, hops, priority, deliver_by, created_at, session_id, expires_at, proposal_op)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)`,
  ).run(
    m.id,
    seq,
    m.chat_kind,
    m.chat_id,
    m.thread_id,
    m.reply_to,
    m.sender_id,
    m.kind,
    m.body,
    m.selectors,
    m.refs,
    m.hops,
    m.priority,
    m.deliver_by,
    m.created_at,
    m.session_id,
    m.expires_at,
    m.authority === null ? null : authorityOp(m.authority),
  );
  tx.query(
    "INSERT INTO message_revisions(message_id, revision, body, created_at) VALUES (?1,0,?2,?3)",
  ).run(m.id, m.body, m.created_at);
  if (m.authority !== null) recordTx(tx, m.authority, m);
  for (const men of mentions) {
    tx.query("INSERT OR IGNORE INTO mentions(message_id, kind, target) VALUES (?1,?2,?3)").run(
      m.id,
      men.kind,
      men.target,
    );
    const target = tx.query(
      "INSERT OR IGNORE INTO mention_targets(message_id, kind, target, principal_id) VALUES (?1,?2,?3,?4)",
    );
    for (const pid of men.resolved) target.run(m.id, men.kind, men.target, pid);
  }
  // Attachments reference READY content, checked here: a blob being
  // collected can't be attached by a racing send.
  m.attachments.forEach((a, i) => {
    const blob = tx
      .query<{ generation: number; size: number; mime: string | null }, [string]>(
        `SELECT generation, size, mime FROM blobs WHERE sha256=?1 AND state='ready'
                         ORDER BY generation DESC LIMIT 1`,
      )
      .get(a.sha256);
    if (blob === null) throw new StoreError({ kind: "blob_gone" });
    if (!sourceHolds(tx, a, m.sender_id, m.created_at, retention)) {
      throw new StoreError({ kind: "attachment_denied", name: a.name });
    }
    tx.query(
      `INSERT INTO attachments(message_id, idx, name, sha256, generation, size, mime)
                     VALUES (?1,?2,?3,?4,?5,?6,?7)`,
    ).run(m.id, i, a.name, a.sha256, blob.generation, blob.size, blob.mime);
  });
  // A reply from an agent session takes the parent's delivery, in THIS
  // transaction: a refused or replayed send takes nothing.
  if (m.session_id !== null && m.reply_to !== null) {
    takeTx(tx, m.reply_to, m.sender_id, m.session_id, m.created_at);
  }
  const deliver = tx.query(
    `INSERT INTO deliveries(message_id, recipient_id, attention, reason, state, updated_at,
                       lease_session_id, lease_expires_at)
                     VALUES (?1,?2,?3,?4,'pending',?5,?6,?7)`,
  );
  for (const r of recipients) {
    // Thread affinity: a follow-up starts leased to the session that handles
    // this recipient's thread while it is active.
    const aff = threadAffinity(tx, m.thread_id, r.principal_id, m.created_at);
    deliver.run(
      m.id,
      r.principal_id,
      r.attention,
      r.reason,
      m.created_at,
      aff?.session ?? null,
      aff?.until ?? null,
    );
  }
  // ask --collect: the woken recipients are the respondents, frozen now; a
  // reply to a collecting question fills its sender's slot.
  if (m.collect_until !== null) {
    const woken = recipients.filter((r) => r.attention === "wake").map((r) => r.principal_id);
    openTx(tx, m.id, m.sender_id, m.collect_until, woken);
  }
  if (m.reply_to !== null) answerTx(tx, m.reply_to, m.sender_id, m.id, m.created_at);
  const remote = tx.query(
    `INSERT INTO message_remote_targets(message_id, principal_id, attention, reason)
                     VALUES (?1,?2,?3,?4)`,
  );
  for (const r of m.remote_targets) remote.run(m.id, r.principal_id, r.attention, r.reason);
  // Logged LAST, so the entry freezes the complete message.
  onEvent(tx, audience, "message.created", m.id, m.created_at);
  return seq;
}
