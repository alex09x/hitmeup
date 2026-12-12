/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A queue device's claim of the next entry on its repository base
// (hitmeup-store project/queue_claim.rs). A claim is keyed: a repeat
// answers with the same entry while the device still holds that fence.
// A claim that asks for a batch may take more entries of the base at once
// (queue-claim-batch.ts, no Rust counterpart).

import type { Database } from "bun:sqlite";
import { delegation } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { record } from "../ops.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { projectPauseTx } from "./pause.ts";
import {
  type Caller,
  COLUMNS,
  type Entry,
  entry,
  intent,
  type Key,
  keyRecord,
  LEASE_MS,
  note,
  OPEN,
  pick,
  queueRow,
  report,
} from "./queue.ts";
import {
  type BatchAsk,
  type Claimed,
  formBatchTx,
  heldPhase,
  holdTx,
  keptAnswer,
  keptPairs,
  mayAct,
  PLAIN,
  type ReplayAsk,
  recoverBatchTx,
  sameAsk,
} from "./queue-claim-batch.ts";
import { allows } from "./queue-policy.ts";
import { type By, type Post, ticketTx } from "./work.ts";
import { needsConsent } from "./work-delegate.ts";
import { lineTx } from "./work-run-end.ts";
import { deviceTx, runTx } from "./work-runs.ts";
import { senderTx } from "./work-sender.ts";

export type { BatchAsk, Claimed, ReplayAsk } from "./queue-claim-batch.ts";

interface ClaimScope {
  device: string;
  repo: string;
  url: string;
  branch: string;
}

const endpoint = (s: ClaimScope) => `queue:claim:${s.repo}`;
const gone = () => new StoreError({ kind: "run_gone" });

/** An enrollment reports its policy for a new claim. A replay is read-only and must still hold its lease. */
export function queueBeginClaim(
  db: ProjectDb,
  caller: Caller,
  repo: string,
  key: string,
  policy: string,
): Claimed | null {
  return queueBeginClaimMode(db, caller, repo, key, policy, false);
}

/** `queueBeginClaim`; `replayOnly`: only a replay, no policy report; `ask`: how the claim asks. */
export function queueBeginClaimMode(
  db: ProjectDb,
  caller: Caller,
  repo: string,
  key: string,
  policy: string,
  replayOnly: boolean,
  ask: ReplayAsk = PLAIN,
): Claimed | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const s = scope(tx, caller, repo, now);
      const again = replayClaim(db, tx, caller, s, key, policy, now, ask);
      if (again !== null || replayOnly || projectPauseTx(tx) !== null) return again;
      tx.query(
        "UPDATE work_queue_devices SET allowed=?2 WHERE device_id=?1 AND allowed IS NOT ?2",
      ).run(s.device, policy);
      return null;
    }),
  );
}

/**
 * Claim the next entry of `repo` for the caller's device. `post`: the line for that entry (its id
 * and the line). `ask`: the claim asked for a batch (null: it did not), with the lines of the
 * entries it may take with the first one; the key keeps whether it did, and a repeat of the key
 * must ask the same way.
 */
export function queueClaim(
  db: ProjectDb,
  caller: Caller,
  repo: string,
  key: Key,
  policy: string,
  post: readonly [number, Post] | null,
  max: number,
  ask: BatchAsk | null = null,
): Claimed | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const s = scope(tx, caller, repo, now);
      const how = { batch: ask !== null };
      const again = replayClaim(db, tx, caller, s, key.key, policy, now, how);
      if (again !== null || projectPauseTx(tx) !== null) return again;
      const rows = tx
        .query<Parameters<typeof queueRow>[0], [string, string]>(
          `SELECT ${COLUMNS} FROM work_queue WHERE url=?1 AND branch=?2
                AND phase IN (${OPEN}) ORDER BY (phase='waiting'),id`,
        )
        .all(s.url, s.branch)
        .map(queueRow);
      const q = pick(tx, rows, s.repo, now);
      if (q === null) return null;
      const t = ticketTx(tx, q.ticket);
      if (t === null) throw new StoreError({ kind: "not_found" });
      const by: By = { actor: caller.agent, role: null, now };
      const mine = post !== null && post[0] === q.id ? post[1] : null;
      if (!intent(q)) {
        if (mine === null) return null;
        actTx(db, tx, caller, q, policy, now);
      }
      // A recovery of a batch takes all its open members; a fresh lead may take followers.
      const recover = ask !== null && q.phase !== "waiting" && q.batch_id !== null;
      const check = (m: Entry) => actTx(db, tx, caller, m, policy, now);
      let taken = [q];
      if (recover) taken = recoverBatchTx(tx, q, ask, check);
      else if (ask !== null) taken = [q, ...formBatchTx(tx, q, ask, check)];
      const batched = recover || taken.length > 1;
      taken.forEach((m, i) => {
        // A recovered member keeps its batch and position; a new batch counts from its lead.
        const at = recover ? ([m.batch_id ?? q.id, m.batch_pos ?? i] as const) : null;
        holdTx(tx, m, s.device, now + LEASE_MS, batched ? (at ?? [q.id, i]) : null);
        const tm = m.id === q.id ? t : ticketTx(tx, m.ticket);
        if (tm === null) throw new StoreError({ kind: "not_found" });
        const body =
          heldPhase(m) === "unknown"
            ? "Landing, result unknown. The Queue is reading the remote."
            : "The Queue is checking the candidate.";
        const own = m.id === q.id ? mine : (ask?.posts.get(m.id) ?? null);
        const line = own === null ? null : lineTx(db, tx, own, note(tm, body), max);
        report(tx, tm, by, "queue_claimed", "queue", line);
      });
      record(tx, keyRecord(key, s.device, endpoint(s), keptAnswer(taken, how.batch)));
      return claimed(
        tx,
        taken.map((m) => m.id),
      );
    }),
  );
}

/** The entries `ids` as a claim's answer: the first one, and the rest. */
function claimed(c: Database, ids: readonly number[]): Claimed {
  const all = ids.map((id) => {
    const q = entry(c, id);
    if (q === null) throw gone();
    return q;
  });
  const [first, ...rest] = all;
  if (first === undefined) throw gone();
  return { entry: first, batch: rest };
}

/**
 * The entries a repeated claim `key` got that the device still holds: each by the fence that
 * claim gave it, in checking, landing or unknown with a live lease, in landing order. Entries
 * since done, retired or taken again are left out; `run_gone` when none is left. A repeat that
 * asks for a batch another way than the saved claim (`ask`, against the flag kept with its
 * answer) is `idempotency_key_reused`.
 */
function replayClaim(
  db: ProjectDb,
  c: Database,
  caller: Caller,
  s: ClaimScope,
  key: string,
  policy: string,
  now: number,
  ask: ReplayAsk,
): Claimed | null {
  const saved = c
    .query<{ response: string }, [string, string, string, number]>(
      `SELECT response FROM operations
        WHERE principal=?1 AND endpoint=?2 AND key=?3 AND expires_at>?4`,
    )
    .get(s.device, endpoint(s), key, now);
  if (saved === null) return null;
  const kept = keptPairs(saved.response);
  if (kept === null) throw gone();
  sameAsk(kept.batch, ask);
  const held = kept.pairs
    .map(([id, fence]) => {
      const q = entry(c, id);
      const live =
        q !== null &&
        q.fence === fence &&
        q.device === s.device &&
        q.until !== null &&
        q.until > now &&
        ["checking", "landing", "unknown"].includes(q.phase);
      return live ? q : null;
    })
    .filter((q): q is Entry => q !== null)
    .sort((a, b) => (a.batch_pos ?? 0) - (b.batch_pos ?? 0));
  if (held.length === 0) throw gone();
  // The landing intent must be reconciled even if the group's seat ends.
  // Its hand-off contains only the landing data.
  for (const q of held) {
    if (intent(q)) continue;
    if (ticketTx(c, q.ticket) === null) throw gone();
    actTx(db, c, caller, q, policy, now);
  }
  const [first, ...rest] = held;
  if (first === undefined) throw gone();
  return { entry: first, batch: rest };
}

function scope(c: Database, caller: Caller, repo: string, now: number): ClaimScope {
  const device = deviceTx(c, caller.agent, caller.session, now);
  if (device === null) throw new StoreError({ kind: "forbidden" });
  const r = c
    .query<{ repo: string; url: string; branch: string }, [string, string, string]>(
      `SELECT repo,url,branch FROM work_queue_devices
         WHERE device_id=?1 AND agent_id=?2 AND repo=?3 AND revoked_at IS NULL`,
    )
    .get(device, caller.agent, repo);
  if (r === null) throw new StoreError({ kind: "forbidden" });
  return { ...r, device };
}

/**
 * Whether the caller may act on entry `q`'s Ticket now, read only (the checks a claim makes, see
 * `actTx`): the route makes lines only for the batch candidates that pass.
 */
export function queueMayAct(db: ProjectDb, caller: Caller, q: Entry, policy: string): boolean {
  return read(db, (c) => mayAct(q, (m) => actTx(db, c, caller, m, policy, clock(db))));
}

/** Whether the caller may act on entry `q`'s Ticket (its group, consent, the device's policy); throws when not. */
function actTx(
  db: ProjectDb,
  c: Database,
  caller: Caller,
  q: Entry,
  policy: string,
  now: number,
): void {
  const t = ticketTx(c, q.ticket);
  if (t === null) throw new StoreError({ kind: "not_found" });
  senderTx(
    c,
    db.projectId,
    t.chat_id,
    { actor: caller.agent, role: null, now },
    Math.min(t.request_seq, t.created_seq),
  );
  permit(c, q, policy);
}

function permit(c: Database, q: Entry, policy: string): void {
  const ticket = ticketTx(c, q.ticket);
  if (ticket === null) throw new StoreError({ kind: "not_found" });
  if (needsConsent(c, ticket))
    throw new StoreError({ kind: "work_rule", message: delegation.CONSENT_REQUIRED });
  const build = runTx(c, q.candidate);
  if (build === null) throw new StoreError({ kind: "not_found" });
  if (!allows(c, policy, build)) throw new StoreError({ kind: "queue_policy_unavailable" });
}
