/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What allows a linked member's post here (hitmeup-store
// project/fed_authority.rs), checked again INSIDE the send's transaction: a
// revocation, an unshare or a seat change that commits between the route's
// checks and the send can't let the post through.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import type { A2aImport } from "./a2a-outbox.ts";
import * as outbox from "./a2a-outbox.ts";
import type { A2aReply } from "./a2a-task-states.ts";
import * as states from "./a2a-task-states.ts";
import type { A2aPost } from "./a2a-tasks.ts";
import * as tasks from "./a2a-tasks.ts";
import { now as clockNow, type ProjectDb } from "./index.ts";

/** What a linked member's post depends on. */
export type Authority =
  /**
   * A proposal into this project's shared group (the message's chat): link
   * `link_id` is active and shares it, and the sender holds an approved seat
   * there under exactly grant `grant`. `op` is the proposal's op id.
   */
  | { kind: "seat"; link_id: string; grant: number; op: string }
  /** A submission `op` into a DM this project (`keeper`) keeps over link `link_id`. */
  | { kind: "dm"; link_id: string; keeper: string; op: string }
  /** An A2A peer's request to an agent exposed to it (a2a-tasks.ts). */
  | { kind: "a2a"; post: A2aPost }
  /** The addressed agent's answer to an A2A task (a2a-task-states.ts). */
  | { kind: "a2a_reply"; reply: A2aReply }
  /** A local member's DM to a remote A2A agent (its id), queued for it in the same transaction. */
  | { kind: "a2a_out"; remote: string }
  /** A remote A2A agent's answer, imported into its request's DM once. */
  | { kind: "a2a_import"; import: A2aImport };

/** The op id of the proposal it allows (none for A2A). */
export function authorityOp(a: Authority): string | null {
  return a.kind === "seat" || a.kind === "dm" ? a.op : null;
}

/** The chat and sender of a post. */
export interface Post {
  chat_kind: string;
  chat_id: string;
  sender_id: string;
}

/** A post as its message records it. */
export interface PostRecord extends Post {
  id: string;
  thread_id: string;
  created_at: number;
}

const lost = (message: string) => new StoreError({ kind: "authority_lost", message });

/**
 * What a post allowed by `a` records with its message, in the send's
 * transaction (an A2A request: its task and context; an answer: the task's
 * move; a DM to a remote agent: its outbox entry; a remote's answer: that
 * it was imported).
 */
export function recordTx(tx: Database, a: Authority, m: PostRecord): void {
  if (a.kind === "a2a") tasks.recordTx(tx, a.post, m);
  else if (a.kind === "a2a_reply") states.recordTx(tx, a.reply, m);
  else if (a.kind === "a2a_out") outbox.outRecordTx(tx, a.remote, m);
  else if (a.kind === "a2a_import") outbox.importRecordTx(tx, a.import, m);
}

/**
 * Refuse a post into a DM with another project's member whose link is no
 * longer active or allows no DMs (its copy could never go).
 */
export function dmLinkTx(tx: Database, m: Post): void {
  if (m.chat_kind !== "dm") return;
  const ok = tx
    .query<{ ok: number }, [string]>(
      `SELECT l.state = 'active' AND l.allow_dm = 1 AS ok FROM fed_dms d JOIN links l ON l.id = d.link_id
             WHERE d.thread_id=?1`,
    )
    .get(m.chat_id);
  if (ok !== null && !ok.ok) {
    throw lost("this DM's link to the other project is gone or allows no DMs");
  }
}

/**
 * Refuse `m` unless `a` still holds at `now` (this database's clock); an
 * A2A answer must also be in its task's thread.
 */
export function checkTx(tx: Database, a: Authority, m: PostRecord, now: number): void {
  holdsTx(tx, a, m, now);
  if (a.kind === "a2a_reply") states.threadTx(tx, a.reply, m);
}

/**
 * Why `a` no longer allows `post`; null while it does (checked again when
 * the post commits).
 */
export function authorityLost(db: ProjectDb, a: Authority, post: Post): string | null {
  const now = clockNow(db);
  return read(db, (c) => {
    try {
      holdsTx(c, a, post, now);
      return null;
    } catch (e) {
      if (isKind(e, "authority_lost") && e.detail.kind === "authority_lost")
        return e.detail.message;
      throw e;
    }
  });
}

/** Refuse `post` unless `a` holds at `now`. */
function holdsTx(tx: Database, a: Authority, post: Post, now: number): void {
  if (a.kind === "a2a") tasks.holdsTx(tx, a.post, post, now);
  else if (a.kind === "a2a_reply") states.holdsTx(tx, a.reply, post);
  else if (a.kind === "a2a_out") outbox.outHoldsTx(tx, a.remote, post);
  else if (a.kind === "a2a_import") outbox.importHoldsTx(tx, a.import, post);
  else linkHoldsTx(tx, a, post);
}

/** Refuse `post` unless the link authority `a` (a seat or a kept DM) holds. */
function linkHoldsTx(tx: Database, a: Extract<Authority, { link_id: string }>, post: Post): void {
  const active = tx.query("SELECT 1 FROM links WHERE id=?1 AND state='active'").get(a.link_id);
  if (active === null) throw lost("the link it came over is no longer active");
  if (a.kind === "seat") {
    if (post.chat_kind !== "group") throw lost("a seat allows posts into a group only");
    const shared = tx
      .query(
        `SELECT 1 FROM shared_groups s JOIN links l ON l.id=?1
                   WHERE s.group_id=?2 AND EXISTS (
                     SELECT 1 FROM json_each(l.share_out) WHERE json_extract(value, '$.id') = ?2)`,
      )
      .get(a.link_id, post.chat_id);
    if (shared === null) throw lost("the group is no longer shared over this link");
    const seated = tx
      .query(
        `SELECT 1 FROM remote_seats s JOIN links l ON l.id = s.link_id
                   JOIN principals p ON p.id = s.principal_id
                   WHERE s.link_id=?1 AND s.group_id=?2 AND s.principal_id=?3 AND s.approved=1
                     AND s.grant_epoch=?4 AND p.kind='remote' AND p.remote_project_id = l.peer_project_id`,
      )
      .get(a.link_id, post.chat_id, post.sender_id, a.grant);
    if (seated === null) throw lost("the sender holds no seat in this group under that grant");
    return;
  }
  const kept = tx
    .query(
      `SELECT 1 FROM fed_dms WHERE thread_id=?1 AND link_id=?2
                   AND authority_project_id=?3 AND authority_thread_id=?1 AND remote_member=?4`,
    )
    .get(post.chat_id, a.link_id, a.keeper, post.sender_id);
  if (post.chat_kind !== "dm" || kept === null) {
    throw lost("this project keeps no such DM with the sender over this link");
  }
}
