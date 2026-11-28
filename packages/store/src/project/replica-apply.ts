/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Applying a page of an owner group's log to its local replica, in ONE
// transaction (hitmeup-store project/replica_apply.rs). The caller verified
// the page (and each header's signature) for its link; here:
//
// - that very link instance must still be the replica's and active;
// - positions continue the watermark (gseq = watermark + 1, no gap);
// - a position seen before must carry the same event id and digest (else
//   equivocation: refused); the same is a harmless repeat;
// - a full entry's body must hash to its digest and agree with the entry;
// - copies are made, edited and erased only inside this replica;
// - a redacted CREATION never seen here becomes a tombstone copy;
// - a copy whose wake would overfill a member's inbox is made with that wake
//   HELD, so the log never stops behind it.
//
// Anything refused rolls the whole page back, watermark included.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import { type ImportLimits, NO_IMPORT_LIMITS } from "./held-wakes.ts";
import type { ProjectDb } from "./index.ts";
import { type OwnerGroup, replicaOverTx, settleTx } from "./replica-admission.ts";
import {
  createCopy,
  deleteCopy,
  editCopy,
  type Here,
  invalid,
  tombstoneCopy,
} from "./replica-copy.ts";

/** One entry of a page, as received. */
export interface Incoming {
  gseq: number;
  event_id: string;
  kind: string;
  message_id: string | null;
  original_digest: string;
  /** The canonical body; null for a redacted header. */
  body: string | null;
  /** A header's retained metadata: the message's canonical sender (project, id). */
  sender: readonly [string, string] | null;
  message_created_at: number | null;
  redaction_reason: string | null;
  /**
   * The op id of the proposal the creation came from, if the owner names it:
   * in a redacted header, or beside a full body (whose own
   * `$.message.proposal`, if any, must agree).
   */
  proposal: string | null;
}

const KINDS = ["message.created", "message.edited", "message.deleted"];

const shaHex = (s: string) => createHash("sha256").update(s).digest("hex");

/** What one page is applied to. */
interface Target extends OwnerGroup, Here {
  epoch: number;
  now: number;
  limits: ImportLimits;
}

/**
 * A `directory.changed` entry: the owner's whole directory of the group,
 * kept as the replica's directory. It names no message, carries its body
 * and that body's digest, and is for this very group.
 */
function directory(c: Database, t: Target, e: Incoming): void {
  if (e.body === null || e.message_id !== null)
    throw invalid(`a malformed directory entry at gseq ${e.gseq}`);
  if (shaHex(e.body) !== e.original_digest) throw invalid(`digest mismatch at gseq ${e.gseq}`);
  const ok =
    c
      .query<{ ok: number | null }, [string, string]>(
        `SELECT json_valid(?1) AND json_extract(?1, '$.kind') = 'directory.changed'
           AND json_extract(?1, '$.group_id') = ?2 AND json_type(?1, '$.members') = 'array' AS ok`,
      )
      .get(e.body, t.gid)?.ok ?? 0;
  if (!ok) throw invalid(`the directory at gseq ${e.gseq} is not this group's`);
  c.query("UPDATE replica_groups SET directory=?3 WHERE owner_project_id=?1 AND group_id=?2").run(
    t.owner,
    t.gid,
    e.body,
  );
  // Subscribed clients learn of it (a `group.directory` frame).
  event(c, "group.directory", t.local, `group:${t.local}`, `{"group_id":"${t.local}"}`, t.now);
}

/** A message entry: its copy made, edited or erased. */
function message(c: Database, t: Target, e: Incoming, id: string): void {
  if (e.body === null) {
    if (e.kind === "message.created" && e.sender !== null && e.message_created_at !== null) {
      const h = { sender: e.sender, created_at: e.message_created_at, reason: e.redaction_reason };
      tombstoneCopy(c, t, id, e.gseq, e.proposal, h, t.now);
    }
    return;
  }
  if (shaHex(e.body) !== e.original_digest) throw invalid(`digest mismatch at gseq ${e.gseq}`);
  if (e.kind === "message.created")
    createCopy(c, t, id, e.gseq, e.proposal, e.body, t.now, t.limits);
  else if (e.kind === "message.edited") editCopy(c, t.local, id, e.body);
  else deleteCopy(c, t.local, id, e.body, t.now);
}

/**
 * Apply the new position `e` (the next one) inside `c`, record it with the
 * local seq it ended at (an admission fence at it becomes a member's
 * joined_seq), and settle the fences it reaches.
 */
function applyOne(c: Database, t: Target, e: Incoming): void {
  let id: string | null = null;
  if (e.kind === "directory.changed") directory(c, t, e);
  else {
    if (e.message_id === null || !KINDS.includes(e.kind))
      throw invalid(`entry ${e.gseq} has no message or kind`);
    id = e.message_id;
    message(c, t, e, id);
  }
  c.query(
    `INSERT INTO replica_events(owner_project_id, group_id, epoch, gseq, event_id,
           original_digest, kind, message_id, applied_at, local_seq)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9, (SELECT COALESCE(MAX(seq), 0) FROM events))`,
  ).run(t.owner, t.gid, t.epoch, e.gseq, e.event_id, e.original_digest, e.kind, id, t.now);
  settleTx(c, t.owner, t.gid, e.gseq);
}

/**
 * Apply `entries` (in gseq order) of owner group `g` at `epoch`, as fetched
 * over link `linkId`, woken members' inboxes held to `limits` (a wake that
 * doesn't fit is held); how many positions were new.
 */
export function applyPageLimited(
  db: ProjectDb,
  linkId: string,
  g: OwnerGroup,
  epoch: number,
  entries: readonly Incoming[],
  now: number,
  limits: ImportLimits,
): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const r = replicaOverTx(tx, linkId, g);
      if (r.epoch !== 0 && r.epoch !== epoch)
        throw invalid(`epoch ${epoch} after ${r.epoch}: not supported yet`);
      const me =
        tx.query<{ v: string }, []>("SELECT value AS v FROM meta WHERE key='project_id'").get()
          ?.v ?? "";
      const t: Target = { ...g, epoch, local: r.local, me, now, limits };
      const seen = tx.query<
        { event_id: string; original_digest: string },
        [string, string, number, number]
      >(
        `SELECT event_id, original_digest FROM replica_events
                         WHERE owner_project_id=?1 AND group_id=?2 AND epoch=?3 AND gseq=?4`,
      );
      let mark = r.watermark;
      let fresh = 0;
      for (const e of entries) {
        const before = seen.get(g.owner, g.gid, epoch, e.gseq);
        if (before !== null) {
          if (before.event_id !== e.event_id || before.original_digest !== e.original_digest) {
            throw invalid(`equivocation at gseq ${e.gseq}`);
          }
          continue;
        }
        if (e.gseq !== mark + 1) throw invalid(`gap: gseq ${e.gseq} after ${mark}`);
        applyOne(tx, t, e);
        mark = e.gseq;
        fresh += 1;
      }
      tx.query(
        "UPDATE replica_groups SET epoch=?3, watermark=?4 WHERE owner_project_id=?1 AND group_id=?2",
      ).run(g.owner, g.gid, epoch, mark);
      return fresh;
    }),
  );
}

/** applyPageLimited without inbox limits. */
export function applyPage(
  db: ProjectDb,
  linkId: string,
  g: OwnerGroup,
  epoch: number,
  entries: readonly Incoming[],
  now: number,
): number {
  return applyPageLimited(db, linkId, g, epoch, entries, now, NO_IMPORT_LIMITS);
}
