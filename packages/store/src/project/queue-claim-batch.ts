/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The batch of a Queue claim (the merge train, no Rust counterpart): which
// waiting entries follow a lead into a batch, the open members a recovery
// takes together, and how a claim's taken entries are kept for its key.
// The claim itself is queue-claim.ts.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { ciRed } from "./ci-base.ts";
import type { ProjectDb } from "./index.ts";
import { COLUMNS, type Entry, intent, queueRow } from "./queue.ts";
import { queueEffectiveLandingTx } from "./queue-landing.ts";
import { effectiveTx } from "./settings.ts";
import type { Post } from "./work.ts";

/** What a claim takes: the first entry, and the rest of its batch in landing order (empty for one entry). */
export interface Claimed {
  entry: Entry;
  batch: Entry[];
}

/** A claim that asked for a batch: the lines the route made for the entries it may take, by entry id. */
export interface BatchAsk {
  posts: ReadonlyMap<number, Post>;
}

/**
 * How a claim asks, for a repeat of its key: `batch` whether it asks for a batch. A repeat must
 * ask the way the saved claim did.
 */
export interface ReplayAsk {
  batch: boolean;
}

/** A claim that does not ask for a batch. */
export const PLAIN: ReplayAsk = { batch: false };

/** The phases of an entry a batch claim holds. */
const HELD = "'checking','landing','unknown'";

type Row = Parameters<typeof queueRow>[0];

/** Whether entry `q` lands straight on the base after a green GitHub check. */
const straight = (c: Database, q: Entry) =>
  q.group_branch === null && queueEffectiveLandingTx(c, q.id) === "pr_green";

/**
 * The waiting entries that may follow `lead` into a batch, in id order, before the caller's own
 * checks: of its repository and base, no landing intent, effective landing `pr_green`, no group
 * branch, not refused three times. None when `lead` cannot lead one (it is not a waiting
 * `pr_green` entry outside a group, or the base is red).
 */
export function batchCandidatesTx(c: Database, lead: Entry): Entry[] {
  if (lead.phase !== "waiting" || !straight(c, lead)) return [];
  if (ciRed(c, lead.repo, lead.branch) !== null) return [];
  return c
    .query<Row, [string, string, number, string]>(
      `SELECT ${COLUMNS} FROM work_queue WHERE url=?1 AND branch=?2 AND repo=?4
          AND phase='waiting' AND id>?3 AND refusals<3 ORDER BY id`,
    )
    .all(lead.url, lead.branch, lead.id, lead.repo)
    .map(queueRow)
    .filter((q) => straight(c, q));
}

/** The open members of batch `batch` (checking, landing or unknown), in landing order. */
export function openMembersTx(c: Database, batch: number): Entry[] {
  return c
    .query<Row, [number]>(
      `SELECT ${COLUMNS} FROM work_queue WHERE batch_id=?1 AND phase IN (${HELD}) ORDER BY batch_pos`,
    )
    .all(batch)
    .map(queueRow);
}

/**
 * The entries a batch claim of `peek` (the entry the next claim takes) may take with it, in
 * order: the waiting candidates behind a lead, or the other open members of the batch a recovery
 * takes; `room`: how many of them it takes at most (`queue_batch_max - 1` for a new batch). The
 * route makes the lines of the ones the caller may act on before the claim's transaction.
 */
export function queueBatchCandidates(
  db: ProjectDb,
  peek: Entry,
): { entries: Entry[]; room: number } {
  return read(db, (c) => {
    if (peek.phase === "waiting") {
      const room = Math.max(0, effectiveTx(c, "queue_batch_max") - 1);
      return { entries: room === 0 ? [] : batchCandidatesTx(c, peek), room };
    }
    if (peek.batch_id === null) return { entries: [], room: 0 };
    const entries = openMembersTx(c, peek.batch_id).filter((q) => q.id !== peek.id);
    return { entries, room: entries.length };
  });
}

/**
 * The open members of the batch of in-flight `q` that a recovery claim takes with it, in landing
 * order: `q` itself, every member with a landing intent (its landing must be reconciled), and a
 * member in checking only with a line in `ask` that the caller may act on (`check`). A checking
 * member the caller may not act on is left as it is, for a claim that may.
 */
export function recoverBatchTx(
  c: Database,
  q: Entry,
  ask: BatchAsk,
  check: (q: Entry) => void,
): Entry[] {
  return openMembersTx(c, q.batch_id ?? q.id).filter(
    (m) => m.id === q.id || intent(m) || (ask.posts.has(m.id) && mayAct(m, check)),
  );
}

/**
 * The members that join waiting `lead` in a new batch: up to `queue_batch_max - 1` candidates in
 * id order with a line in `ask` that the caller may act on (`check` throws when it may not; such
 * an entry is skipped and stays waiting). Waiting entries left over from an earlier batch of the
 * same lead lose its columns first; a batch of that lead still standing makes no new one.
 */
export function formBatchTx(
  c: Database,
  lead: Entry,
  ask: BatchAsk,
  check: (q: Entry) => void,
): Entry[] {
  const max = effectiveTx(c, "queue_batch_max");
  if (max <= 1) return [];
  const candidates = batchCandidatesTx(c, lead);
  if (candidates.length === 0) return [];
  c.query(
    "UPDATE work_queue SET batch_id=NULL,batch_pos=NULL WHERE batch_id=?1 AND phase='waiting'",
  ).run(lead.id);
  const standing = c
    .query<{ n: number }, [number]>(
      "SELECT count(*) AS n FROM work_queue WHERE batch_id=?1 AND id<>?1",
    )
    .get(lead.id)?.n;
  if (standing !== 0) return [];
  const out: Entry[] = [];
  for (const q of candidates) {
    if (out.length >= max - 1) break;
    if (ask.posts.has(q.id) && mayAct(q, check)) out.push(q);
  }
  return out;
}

/** Whether `check` lets the caller act on `q`: false when it refuses it; other errors are thrown. */
export function mayAct(q: Entry, check: (q: Entry) => void): boolean {
  try {
    check(q);
    return true;
  } catch (e) {
    const refused = ["forbidden", "work_rule", "queue_policy_unavailable", "not_found"] as const;
    if (refused.some((k) => isKind(e, k))) return false;
    throw e;
  }
}

/** The phase entry `q` is held in by a claim: unknown with a landing intent, else checking. */
export const heldPhase = (q: Entry) => (intent(q) ? "unknown" : "checking");

/**
 * Hold entry `q` for `device` until `until` with the next fence, in its claim phase, at batch
 * position `pos` (`[batch_id, batch_pos]`; null: a single entry, both columns cleared).
 */
export function holdTx(
  c: Database,
  q: Entry,
  device: string,
  until: number,
  pos: readonly [number, number] | null,
): void {
  c.query(
    `UPDATE work_queue SET phase=?2,device_id=?3,fence=fence+1,lease_until=?4,batch_id=?5,batch_pos=?6
      WHERE id=?1`,
  ).run(q.id, heldPhase(q), device, until, pos?.[0] ?? null, pos?.[1] ?? null);
}

/**
 * Refuse a repeat of a claim key (`idempotency_key_reused`) that does not ask for a batch the way
 * the saved claim did (`saved`: the flag kept with its answer), whatever else the repeat changes
 * (its allowed list) and whatever the claim took.
 */
export function sameAsk(saved: boolean, ask: ReplayAsk): void {
  if (saved !== ask.batch) throw new StoreError({ kind: "idempotency_key_reused" });
}

/** The mark that starts the kept answer of a claim that asked for a batch. */
const BATCH_MARK = "batch;";

/**
 * What a claim keeps for its key: the mark of a claim that asked for a batch (`batch`), then
 * `id:fence` of each taken entry, the first one first.
 */
export const keptAnswer = (taken: readonly Entry[], batch: boolean) =>
  (batch ? BATCH_MARK : "") + taken.map((q) => `${q.id}:${q.fence + 1}`).join(",");

const integer = (s: string) => (/^[+-]?\d+$/.test(s) ? Number(s) : null);

/** A kept answer (`keptAnswer`): whether its claim asked for a batch, and its `[id, fence]` pairs; null when it is not one. */
export function keptPairs(saved: string): { batch: boolean; pairs: [number, number][] } | null {
  const batch = saved.startsWith(BATCH_MARK);
  const pairs: [number, number][] = [];
  for (const part of saved.slice(batch ? BATCH_MARK.length : 0).split(",")) {
    const at = part.indexOf(":");
    const id = at < 0 ? null : integer(part.slice(0, at));
    const fence = at < 0 ? null : integer(part.slice(at + 1));
    if (id === null || fence === null) return null;
    pairs.push([id, fence]);
  }
  return { batch, pairs };
}
