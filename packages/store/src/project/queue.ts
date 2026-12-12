/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Queue enrollment, admission and exclusive claims on a repository base
// (hitmeup-store project/queue.rs). Claims are queue-claim.ts, landing ends
// queue-finish.ts, intake queue-intake.ts, a person's controls
// queue-control.ts, device policies queue-policy.ts.

import type { Database } from "bun:sqlite";
import type { OwnerSeatReason } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import type { OpRecord } from "../ops.ts";
import { deviceLive } from "./agent-sessions.ts";
import { ciHolds, ciRed, ciStop } from "./ci-base.ts";
import { ciRerunHold, ciRerunReason } from "./ci-base-rerun.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { roster } from "./queue-policy.ts";
import { type By, changedTx, logTx, type Ticket, ticketTx } from "./work.ts";
import { deviceTx, runTx } from "./work-runs.ts";
import { senderTx } from "./work-sender.ts";
import { repoTx } from "./work-setup.ts";

export type { Lines, Step } from "./queue-finish.ts";

export const LEASE_MS = 10 * 60 * 1000;
export const OPEN = "'waiting','checking','landing','unknown'";

export interface Entry {
  id: number;
  ticket: string;
  accepted_rev: number;
  candidate: string;
  repo: string;
  url: string;
  branch: string;
  phase: string;
  fence: number;
  device: string | null;
  until: number | null;
  old: string | null;
  head: string | null;
  observed: string | null;
  cancel: boolean;
  current_rev: number;
  refusals: number;
  problem: string | null;
  /** The branch of its Request's group the Ticket lands on instead of the base; null: the base. */
  group_branch: string | null;
  /** The id of the lead entry of the batch the entry lands in; null for a single entry. */
  batch_id: number | null;
  /** The 0-based position in the batch (the landing order); null outside a batch. */
  batch_pos: number | null;
}

/**
 * Entry `id` leaves its batch: both batch columns are cleared. A batch member that goes back to
 * waiting calls this in the same transaction; done and retired entries keep their columns.
 */
export function leaveBatchTx(c: Database, id: number): void {
  c.query("UPDATE work_queue SET batch_id=NULL, batch_pos=NULL WHERE id=?1").run(id);
}

/** Whether entry `q` holds a landing intent. */
export const intent = (q: Entry) => q.phase === "landing" || q.phase === "unknown";

/**
 * The staging ref of entry `q`. An intent survives a claim change: the
 * checked head is the immutable name, independent of the new device's fence.
 */
export const stagingRef = (q: Entry) =>
  `refs/heads/hmu/queue/${q.ticket.toLowerCase()}/${q.head ?? ""}`;

export interface Caller {
  agent: string;
  session: string;
}

export interface Key {
  key: string;
  digest: Uint8Array;
}

/** The kept answer of keyed call `k` by device `device` at `endpoint`. */
export function keyRecord(k: Key, device: string, endpoint: string, response: string): OpRecord {
  return {
    principal: device,
    endpoint,
    key: k.key,
    digest: k.digest,
    status: 200,
    response,
    expires_at: Number.MAX_SAFE_INTEGER,
  };
}

export const COLUMNS = `id,ticket_id AS ticket,accepted_rev,candidate_id AS candidate,repo,url,branch,phase,fence,
    device_id AS device,lease_until AS until,old_sha AS old,head_sha AS head,observed_sha AS observed,cancel,
    current_rev,refusals,problem,group_branch,batch_id,batch_pos`;

type Row = Omit<Entry, "cancel"> & { cancel: number };
export const queueRow = (r: Row): Entry => ({ ...r, cancel: r.cancel !== 0 });

export function entry(c: Database, id: number): Entry | null {
  const r = c.query<Row, [number]>(`SELECT ${COLUMNS} FROM work_queue WHERE id=?1`).get(id);
  return r === null ? null : queueRow(r);
}

/** Ticket `id`'s open queue entry. */
export function liveTicket(c: Database, id: string): Entry | null {
  const r = c
    .query<Row, [string]>(
      `SELECT ${COLUMNS} FROM work_queue WHERE ticket_id=?1 AND phase IN (${OPEN})`,
    )
    .get(id);
  return r === null ? null : queueRow(r);
}

/** The caller's device, when it is enrolled for this repository base. */
export function authorize(
  c: Database,
  caller: Caller,
  repo: string,
  url: string,
  branch: string,
  now: number,
): string {
  const device = deviceTx(c, caller.agent, caller.session, now);
  if (device === null) throw new StoreError({ kind: "forbidden" });
  const holds = c
    .query<{ x: number }, [string, string, string, string, string]>(
      `SELECT EXISTS(SELECT 1 FROM work_queue_devices WHERE device_id=?1
         AND agent_id=?2 AND repo=?3 AND url=?4 AND branch=?5 AND revoked_at IS NULL) AS x`,
    )
    .get(device, caller.agent, repo, url, branch)?.x;
  if (holds !== 1) throw new StoreError({ kind: "forbidden" });
  return device;
}

export const available = (c: Database, repo: string, url: string, branch: string) =>
  eligible(c, repo, url, branch, () => true);

/** The agent of the first live enrolled device of this base that `permits` lets through. */
export function eligible(
  c: Database,
  repo: string,
  url: string,
  branch: string,
  permits: (agent: string, device: string) => boolean,
): string | null {
  const pairs = c
    .query<{ agent_id: string; device_id: string }, [string, string, string]>(
      `SELECT agent_id,device_id FROM work_queue_devices
        WHERE repo=?1 AND url=?2 AND branch=?3 AND revoked_at IS NULL ORDER BY device_id`,
    )
    .all(repo, url, branch);
  for (const { agent_id: agent, device_id: device } of pairs) {
    if (deviceLive(c, agent, device) && permits(agent, device)) return agent;
  }
  return null;
}

/** Whether `actor` may act in Ticket `t`'s group. */
export function group(
  c: Database,
  project: string,
  t: Ticket,
  actor: string,
  now: number,
): boolean {
  try {
    senderTx(
      c,
      project,
      t.chat_id,
      { actor, role: null, now },
      Math.min(t.request_seq, t.created_seq),
    );
    return true;
  } catch (e) {
    if (isKind(e, "forbidden") || isKind(e, "work_rule")) return false;
    throw e;
  }
}

export const note = (t: Ticket, body: string) => `${t.code}#${t.n}: ${body}`;

export const landing = () =>
  new StoreError({ kind: "work_rule", message: "landing: wait for the result" });

/** A Ticket in the queue leaves it, unless its landing has begun. */
export function retireBeforeIntent(c: Database, ticket: Ticket): void {
  if (ticket.state !== "queue") return;
  const q = liveTicket(c, ticket.id);
  if (q === null || intent(q)) throw landing();
  c.query("UPDATE work_queue SET phase='retired' WHERE id=?1").run(q.id);
}

export function report(
  tx: Database,
  t: Ticket,
  by: By,
  op: string,
  to: string,
  line: string | null,
): void {
  reportWithNote(tx, t, by, op, to, line, null);
}

/** Journal the queue's change of Ticket `t` (a new revision only when its state changes). */
export function reportWithNote(
  tx: Database,
  t: Ticket,
  by: By,
  op: string,
  to: string,
  line: string | null,
  note: string | null,
): void {
  const rev = t.rev + (t.state !== to ? 1 : 0);
  logTx(tx, "ticket", t.id, rev, op, by.actor, [t.state, to], note, line, by.now);
  changedTx(tx, "ticket", t.id, t.chat_id, to, rev, by.now);
}

export const queueNow = (db: ProjectDb) => clock(db);

export function queueEnrolled(db: ProjectDb, caller: Caller, repo: string): boolean {
  return read(db, (c) => {
    const d = deviceTx(c, caller.agent, caller.session, clock(db));
    if (d === null) return false;
    return (
      c
        .query<{ x: number }, [string, string, string]>(
          `SELECT EXISTS(SELECT 1 FROM work_queue_devices
                WHERE device_id=?1 AND agent_id=?2 AND repo=?3 AND revoked_at IS NULL) AS x`,
        )
        .get(d, caller.agent, repo)?.x === 1
    );
  });
}

export function queueAuthorizedEntry(db: ProjectDb, id: number, caller: Caller): Entry | null {
  return read(db, (c) => {
    const q = entry(c, id);
    if (q === null) return null;
    authorize(c, caller, q.repo, q.url, q.branch, clock(db));
    return q;
  });
}

/** What Ticket `ticket` waits for in the queue, as the board shows it. */
export function queueAttention(db: ProjectDb, ticket: Ticket): string | null {
  return attention(db, ticket).code;
}

/** The owner-seat reason behind `no_group_device` for `ticket`, if that is what it waits for. */
export function queueBlocker(db: ProjectDb, ticket: Ticket): OwnerSeatReason | null {
  return attention(db, ticket).seat;
}

type Attention = { code: string | null; seat: OwnerSeatReason | null };

function attention(db: ProjectDb, ticket: Ticket): Attention {
  const only = (code: string | null): Attention => ({ code, seat: null });
  return read(db, (c): Attention => {
    const now = clock(db);
    const q = liveTicket(c, ticket.id);
    if (q !== null) {
      const free = available(c, q.repo, q.url, q.branch) !== null;
      const held = q.until !== null && q.until > now;
      if (q.refusals >= 3) return only("refused_person");
      if (!intent(q) && ciRerunHold(c, q.repo, q.branch, now) !== null) return only("base_rerun");
      if (!intent(q) && ciHolds(c, q.repo, q.branch, ticket.request_id) !== null)
        return only("base_red");
      if (q.phase === "checking" && held && free) return only("checking");
      if ((q.phase === "waiting" || q.phase === "checking") && !free) return only("no_device");
      if (q.phase === "waiting" || q.phase === "checking") return only("waiting");
      if (q.phase === "landing" && held && free) return only("landing");
      if (!free || !held) return only("unknown_person");
      return only("unknown");
    }
    if (ticket.state !== "accepted") return only(null);
    if (ticket.queue_hold) return only("withdrawn");
    if (ticket.accepted_candidate_id === null) return only("no_candidate");
    const b = runTx(c, ticket.accepted_candidate_id);
    if (b === null) throw new StoreError({ kind: "not_found" });
    const binding = repoTx(c, b.repo);
    if (binding === null || binding.url !== b.repo_url || binding.base !== b.base)
      return only("binding_changed");
    // The Queue admits no Ticket of the base while the failed jobs of its head are rerun.
    if (ciRerunHold(c, b.repo, b.base, now) !== null) return only("base_rerun");
    const r = roster(c, db.projectId, ticket, b, now);
    return "why" in r ? { code: r.why, seat: r.seat ?? null } : only(null);
  });
}

/**
 * What the Queue reports of Ticket `ticket`: while the failed jobs of the base head are rerun or
 * the base is red, why it waits; else the remote's problem. An accepted Ticket outside the Queue
 * has a reason only while the hold keeps it from entering.
 */
export const queueProblem = (db: ProjectDb, ticket: string) =>
  read(db, (c) => {
    const q = liveTicket(c, ticket);
    if (q === null) return admissionHeld(c, ticket, clock(db));
    const t = intent(q) ? null : ticketTx(c, ticket);
    const stop = t === null ? null : ciStop(c, q.repo, q.branch, t.request_id, clock(db));
    return stop ?? q.problem;
  });

/** Why accepted Ticket `id` does not enter the Queue at `now`: a standing rerun hold; else null. */
function admissionHeld(c: Database, id: string, now: number): string | null {
  const t = ticketTx(c, id);
  if (t === null || t.state !== "accepted" || t.queue_hold || t.accepted_candidate_id === null)
    return null;
  const b = runTx(c, t.accepted_candidate_id);
  const hold = b === null ? null : ciRerunHold(c, b.repo, b.base, now);
  return hold === null ? null : ciRerunReason(hold);
}

/**
 * What the Queue kept of its last refusal of Ticket `t`'s candidate: the candidate's id and
 * the facts (JSON: failed checks, conflict) the Runner sent; null when the Ticket has since
 * moved to another candidate or the refusal kept nothing.
 */
export function queueRefusal(
  db: ProjectDb,
  t: Ticket,
): { candidate: string; facts: string } | null {
  return read(db, (c) => {
    const r = c
      .query<{ candidate: string; facts: string }, [string]>(
        `SELECT candidate_id AS candidate, checks AS facts FROM work_queue
          WHERE ticket_id=?1 AND phase='retired' AND checks IS NOT NULL ORDER BY id DESC LIMIT 1`,
      )
      .get(t.id);
    if (r === null) return null;
    const mine =
      (t.candidate_id === null || t.candidate_id === r.candidate) &&
      (t.candidate_id === r.candidate || t.fix_source_id === r.candidate);
    return mine ? r : null;
  });
}

const blocked = (q: Entry, repo: string, now: number) =>
  q.repo !== repo || (q.until !== null && q.until > now) || q.refusals >= 3;

/**
 * The entry a claim of `repo` takes among its open `rows`, in queue order (one in flight first,
 * then the oldest waiting), or null. The first entry decides, as ever. While the base is red an
 * ordinary first entry without a landing intent is skipped (it stays waiting, untouched, and is
 * claimed when the base is green again) and the first claimable entry of the "fix main" Request
 * is taken instead, wherever it stands: it is what turns the state green. An entry with a landing
 * intent is settled, not abandoned. While the failed jobs of the base head are rerun (a standing
 * hold) no entry without a landing intent is taken, not even one of the "fix main" Request.
 * Any entry in flight with a live lease keeps the lane busy: a batch holds several at once.
 */
export function pick(c: Database, rows: Entry[], repo: string, now: number): Entry | null {
  const head = rows[0];
  if (head === undefined) return null;
  if (rows.some((q) => q.phase !== "waiting" && q.until !== null && q.until > now)) return null;
  if (!intent(head) && ciRerunHold(c, head.repo, head.branch, now) !== null) return null;
  const request = (q: Entry) => ticketTx(c, q.ticket)?.request_id ?? null;
  const red = ciRed(c, head.repo, head.branch);
  if (red === null || intent(head) || request(head) === red.request_id) {
    return blocked(head, repo, now) ? null : head;
  }
  if (red.request_id === null) return null;
  const fix = (q: Entry) => !blocked(q, repo, now) && !intent(q) && request(q) === red.request_id;
  return rows.find(fix) ?? null;
}

/** The entry the next claim of `repo` takes (see `pick`), or null. */
export function queuePeek(db: ProjectDb, repo: string): Entry | null {
  return read(db, (c) => {
    const rows = c
      .query<Row, [string]>(
        `SELECT ${COLUMNS} FROM work_queue WHERE repo=?1
                AND phase IN (${OPEN}) ORDER BY (phase='waiting'),id`,
      )
      .all(repo)
      .map(queueRow);
    return pick(c, rows, repo, clock(db));
  });
}
