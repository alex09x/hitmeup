/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Lead Runs: the opening of a round for a Ticket, the Runs that wait for a
// claim, and the claim, renewal and expiry of a Run by a runner of the
// coordinator role (the patterns of work-plan-review.ts). The end and its
// decision are in lead-decide.ts.

import type { Database } from "bun:sqlite";
import { work as proto } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import { immediate, transaction } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import {
  afterLostTx,
  countRoundTx,
  EXPIRED_REASON,
  findLead,
  type LeadCause,
  type LeadRun,
  leadRoundsMaxTx,
  liveLeadOf,
  openRoundTx,
} from "./lead-core.ts";
import { projectPauseTx } from "./pause.ts";
import { type By, logTx, type Request, requestTx, type Ticket, ticketTx } from "./work.ts";
import { deviceTx } from "./work-runs.ts";
import { senderTx } from "./work-sender.ts";
import { runnerTx } from "./work-setup.ts";
import { ROLE } from "./work-shape.ts";
import { LEASE_MS } from "./work-shape-attempts.ts";

export { LEASE_MS as LEAD_LEASE_MS };

/** What a claim hands the lead: the Run, its Ticket and Request, and the most rounds. */
export interface ClaimedLead {
  run: LeadRun;
  ticket: Ticket;
  request: Request;
  rounds_max: number;
}

export interface LeadClaim {
  key: string;
  digest: Uint8Array;
  session: string;
}

const gone = () => new StoreError({ kind: "run_gone" });
const forbidden = () => new StoreError({ kind: "forbidden" });

export function workLeadRun(db: ProjectDb, id: string): LeadRun | null {
  return read(db, (c) => findLead(c, id));
}

/**
 * Hand Ticket `id` to the lead for `cause`: it waits for the lead and a lead
 * Run is opened (the Run). When its lead rounds are used it waits for a
 * person with the summary of the rounds instead (null).
 */
export function workLeadOpen(
  db: ProjectDb,
  id: string,
  cause: LeadCause,
  asked: By,
): LeadRun | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const t = ticketTx(tx, id);
      if (t === null) throw new StoreError({ kind: "not_found" });
      if (!proto.ticketOpen(t.state as proto.TicketState)) {
        throw new StoreError({ kind: "work_rule", message: `The Ticket is ${t.state}.` });
      }
      return openRoundTx(tx, t, cause, { ...asked, now: clock(db) });
    }),
  );
}

/** Whether Ticket `t` still waits for the lead. */
const waitsFor = (t: Ticket | null, run: LeadRun): t is Ticket =>
  t !== null &&
  t.waits === "lead" &&
  (proto.ticketOpen(t.state as proto.TicketState) ||
    (t.state === "done" && run.cause === "review_cap"));

/** The open lead Runs whose Ticket waits for the lead, the oldest first. */
export function workLeadPending(db: ProjectDb): LeadRun[] {
  return read(db, (c) =>
    c
      .query<{ id: string }, []>(
        `SELECT l.id AS id FROM work_lead_runs l JOIN work_tickets t ON t.id=l.ticket_id
           WHERE l.state='open' AND t.waits='lead' ORDER BY l.created_at, l.id`,
      )
      .all()
      .flatMap(({ id }) => findLead(c, id) ?? []),
  );
}

/** The lead `by` holds a live session of an enrolled device with the coordinator role: its device. */
function leadDevice(c: Database, by: By, session: string): string {
  const device = deviceTx(c, by.actor, session, by.now);
  const role = c
    .query<{ x: number }, [string, string]>(
      "SELECT EXISTS(SELECT 1 FROM functional_roles WHERE principal_id=?1 AND role=?2) AS x",
    )
    .get(by.actor, ROLE)?.x;
  if (device === null || role !== 1 || runnerTx(c, by.actor, device) === null) throw forbidden();
  return device;
}

/** A refusal of the lead's right: the Run is lost. */
function lost<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (isKind(e, "forbidden") || isKind(e, "work_rule")) throw gone();
    throw e;
  }
}

/**
 * Lead Run `run` was claimed at fence `fence` by the caller: its agent, on
 * the device of session `session`. Otherwise the Run is gone for the caller.
 */
export function heldLeadTx(
  c: Database,
  run: LeadRun,
  fence: number,
  by: By,
  session: string,
): void {
  if (
    run.agent_id !== by.actor ||
    fence !== run.fence ||
    deviceTx(c, by.actor, session, by.now) !== run.device_id
  )
    throw gone();
}

/**
 * The Ticket of lead Run `run` while the Run is live at fence `fence`: held
 * by the caller's device, its lease unexpired, and the Ticket still waiting
 * for the lead.
 */
export function liveLeadTx(
  c: Database,
  db: ProjectDb,
  run: LeadRun,
  fence: number,
  by: By,
  session: string,
): Ticket {
  heldLeadTx(c, run, fence, by, session);
  const t = ticketTx(c, run.ticket_id);
  if (run.state !== "claimed" || (run.lease_until ?? 0) <= by.now || !waitsFor(t, run)) {
    throw gone();
  }
  lost(() => leadDevice(c, by, session));
  lost(() => senderTx(c, db.projectId, t.chat_id, { ...by, role: ROLE }, t.request_seq));
  return t;
}

function snapshot(c: Database, run: LeadRun, t: Ticket): ClaimedLead {
  const request = requestTx(c, t.request_id);
  if (request === null) throw gone();
  return { run, ticket: t, request, rounds_max: leadRoundsMaxTx(c) };
}

function replay(
  c: Database,
  db: ProjectDb,
  by: By,
  session: string,
  key: string,
  digest: Uint8Array,
): ClaimedLead | null {
  const device = deviceTx(c, by.actor, session, by.now);
  if (device === null) throw forbidden();
  const saved = c
    .query<{ id: string; claim_digest: Uint8Array }, [string, string]>(
      "SELECT id,claim_digest FROM work_lead_runs WHERE device_id=?1 AND claim_key=?2",
    )
    .get(device, key);
  if (saved === null) return null;
  if (!sameBytes(saved.claim_digest, digest)) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  const run = findLead(c, saved.id);
  if (run === null) throw gone();
  return snapshot(c, run, liveLeadTx(c, db, run, run.fence, by, session));
}

/** Replay of the claim `key`, when the same claim was made before. */
export function workLeadClaimAgain(
  db: ProjectDb,
  by: By,
  session: string,
  key: string,
  digest: Uint8Array,
): ClaimedLead | null {
  return read(db, (c) =>
    transaction(c, "DEFERRED", (tx) =>
      replay(tx, db, { ...by, now: clock(db) }, session, key, digest),
    ),
  );
}

/**
 * Claim lead Run `id` as the lead `asked` (a runner of the coordinator
 * role). Null when the Run does not wait for a claim any more; a Run whose
 * Ticket stopped waiting for the lead is retired then. The claim keeps the
 * Ticket's revision (the fence) and its candidate.
 */
export function workLeadClaim(
  db: ProjectDb,
  id: string,
  asked: By,
  ask: LeadClaim,
): ClaimedLead | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const again = replay(tx, db, by, ask.session, ask.key, ask.digest);
      if (again !== null || projectPauseTx(tx) !== null) return again;
      const device = leadDevice(tx, by, ask.session);
      const run = findLead(tx, id);
      if (run === null) throw new StoreError({ kind: "not_found" });
      if (run.state !== "open") return null;
      const t = ticketTx(tx, run.ticket_id);
      if (!waitsFor(t, run)) {
        tx.query("UPDATE work_lead_runs SET state='retired', ended_at=?2 WHERE id=?1").run(
          id,
          by.now,
        );
        return null;
      }
      senderTx(tx, db.projectId, t.chat_id, { ...by, role: ROLE }, t.request_seq);
      tx.query(
        `UPDATE work_lead_runs SET state='claimed', agent_id=?2, device_id=?3, lease_until=?4,
                fence=?5, candidate_id=?6, claim_key=?7, claim_digest=?8, claimed_at=?9 WHERE id=?1`,
      ).run(
        id,
        by.actor,
        device,
        by.now + LEASE_MS,
        t.rev,
        t.candidate_id,
        ask.key,
        ask.digest,
        by.now,
      );
      const claimed = findLead(tx, id);
      if (claimed === null) throw gone();
      return snapshot(tx, claimed, t);
    }),
  );
}

/** Keep lead Run `id` (fence `fence`) for another lease; the time it holds until. Only its holder may. */
export function workLeadRenew(
  db: ProjectDb,
  id: string,
  fence: number,
  asked: By,
  session: string,
): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const run = findLead(tx, id);
      if (run === null) throw gone();
      liveLeadTx(tx, db, run, fence, by, session);
      const until = by.now + LEASE_MS;
      tx.query("UPDATE work_lead_runs SET lease_until=?2 WHERE id=?1").run(id, until);
      return until;
    }),
  );
}

/** The claimed lead Runs whose lease ended by `now`, the oldest first (64 at most). */
export function workLeadOverdue(db: ProjectDb, now: number): LeadRun[] {
  return read(db, (c) =>
    c
      .query<{ id: string }, [number]>(
        `SELECT id FROM work_lead_runs WHERE state='claimed' AND lease_until<=?1
           ORDER BY lease_until LIMIT 64`,
      )
      .all(now)
      .flatMap(({ id }) => findLead(c, id) ?? []),
  );
}

/**
 * Expire lead Run `id` if its lease ended; whether it did. It counts as a
 * round, with a journal entry (`lead_expired`): the next round opens, or the
 * Ticket waits for a person when its rounds are used. A Run whose Ticket no
 * longer waits for the lead is retired and counts as nothing.
 */
export function workLeadExpire(db: ProjectDb, id: string): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const run = findLead(tx, id);
      if (run === null || run.state !== "claimed" || (run.lease_until ?? 0) > now) return false;
      const t = ticketTx(tx, run.ticket_id);
      if (!waitsFor(t, run)) {
        tx.query("UPDATE work_lead_runs SET state='retired', ended_at=?2 WHERE id=?1").run(id, now);
        return true;
      }
      tx.query("UPDATE work_lead_runs SET state='expired', why=?3, ended_at=?2 WHERE id=?1").run(
        id,
        now,
        EXPIRED_REASON,
      );
      countRoundTx(tx, t.id);
      const by: By = { actor: run.agent_id ?? t.created_by, role: null, now };
      const states = [t.state, t.state] as const;
      logTx(tx, "ticket", t.id, t.rev, "lead_expired", by.actor, states, EXPIRED_REASON, null, now);
      afterLostTx(tx, run, by);
      return true;
    }),
  );
}

/** The open or claimed lead Run of Ticket `ticket`, if one. */
export function workLeadLive(db: ProjectDb, ticket: string): LeadRun | null {
  return read(db, (c) => liveLeadOf(c, ticket));
}
