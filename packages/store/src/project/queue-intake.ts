/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How accepted Tickets enter the queue and leave it when no device can land
// them (hitmeup-store project/queue_intake.rs), and how a device enrolls
// for a repository base.

import type { Database } from "bun:sqlite";
import { delegation, ownerSeatText, REBUILD } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { deviceLive } from "./agent-sessions.ts";
import { ciRerunHold } from "./ci-base-rerun.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { projectPauseTx } from "./pause.ts";
import { type Entry, entry, note, report, reportWithNote } from "./queue.ts";
import { type Roster, roster } from "./queue-policy.ts";
import { groupTargetTx, heldByGroupTx } from "./request-groups-order.ts";
import { type By, type Post, requestTx, type Ticket, ticketTx } from "./work.ts";
import { alreadyDone } from "./work-already-done.ts";
import { lineTx } from "./work-run-end.ts";
import { type Run, runTx } from "./work-runs.ts";
import { adminTx, type Repo, repoTx } from "./work-setup.ts";

const notFound = () => new StoreError({ kind: "not_found" });

function loaded(c: Database, q: Entry): [Ticket, Run] {
  const t = ticketTx(c, q.ticket);
  const b = runTx(c, q.candidate);
  if (t === null || b === null) throw notFound();
  return [t, b];
}

/** The waiting or checking entries no device can land now: (entry, Ticket, build agent). */
export function queueUnavailable(db: ProjectDb): [number, string, string][] {
  return read(db, (c) => {
    const out: [number, string, string][] = [];
    const ids = c
      .query<{ id: number }, []>("SELECT id FROM work_queue WHERE phase IN ('waiting','checking')")
      .all();
    for (const { id } of ids) {
      const q = entry(c, id);
      if (q === null) continue;
      const [t, b] = loaded(c, q);
      if (unavailableReason(c, db.projectId, q, t, b, clock(db)) !== null)
        out.push([q.id, t.id, b.agent_id]);
    }
    return out;
  });
}

/** Retire entry `id` when no device can land it: its Ticket is back in Accepted. Whether it was. */
export function queueRetireUnavailable(
  db: ProjectDb,
  id: number,
  by: By,
  post: Post | null,
  max: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const q = entry(tx, id);
      if (q === null || (q.phase !== "waiting" && q.phase !== "checking")) return false;
      const [t, b] = loaded(tx, q);
      const why = unavailableReason(tx, db.projectId, q, t, b, by.now);
      if (why === null) return false;
      tx.query("UPDATE work_queue SET phase='retired',lease_until=NULL WHERE id=?1").run(id);
      tx.query("UPDATE work_tickets SET state='accepted',rev=rev+1,updated_at=?2 WHERE id=?1").run(
        t.id,
        by.now,
      );
      const body = note(t, `${why} The Ticket is back in Accepted.`);
      const line = post === null ? null : lineTx(db, tx, post, body, max);
      reportWithNote(tx, t, by, "queue_unavailable", "accepted", line, why);
      return true;
    }),
  );
}

/** Enroll device `device` of `agent` as the Queue of repository `repo`. */
export function queueEnroll(
  db: ProjectDb,
  agent: string,
  device: string,
  repo: string,
  admin: string,
): Repo {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, admin);
      if (!deviceLive(tx, agent, device)) throw new StoreError({ kind: "device_revoked" });
      const runner = tx
        .query<{ x: number }, [string]>(
          "SELECT EXISTS(SELECT 1 FROM work_runners WHERE device_id=?1) AS x",
        )
        .get(device)?.x;
      if (runner === 1)
        throw new StoreError({
          kind: "work_rule",
          message: "Enroll a separate device for the Queue.",
        });
      const r = repoTx(tx, repo);
      if (r === null) throw notFound();
      const { changes } = tx
        .query(
          `INSERT INTO work_queue_devices(device_id,agent_id,repo,url,branch) VALUES (?1,?2,?3,?4,?5)
                 ON CONFLICT(device_id) DO UPDATE SET revoked_at=NULL WHERE
                   agent_id=excluded.agent_id AND repo=excluded.repo AND url=excluded.url AND branch=excluded.branch`,
        )
        .run(device, agent, r.name, r.url, r.base);
      if (changes === 0) {
        throw new StoreError({
          kind: "work_rule",
          message: "This Queue device is enrolled for another binding.",
        });
      }
      return r;
    }),
  );
}

/** The accepted Tickets a device may take into the queue, in the journal's acceptance order: (Ticket, rev, agent). */
export function queueAdmissions(db: ProjectDb): [string, number, string][] {
  return read(db, (c) =>
    admissionsTx(c, db.projectId, clock(db)).map(({ ticket, agent }) => [
      ticket.id,
      ticket.rev,
      agent,
    ]),
  );
}

/** An accepted Ticket that may go to the Queue: the Ticket, its accepted candidate and the device agent that admits it. */
export interface Admission {
  ticket: Ticket;
  build: Run;
  agent: string;
}

/** The accepted Tickets of project `project` a device may take into the queue at `now`, in the journal's acceptance order. */
export function admissionsTx(c: Database, project: string, now: number): Admission[] {
  return acceptedTx(c, project, now).flatMap(({ ticket, build, roster: r }) =>
    "agent" in r ? [{ ticket, build, agent: r.agent }] : [],
  );
}

/** An accepted Ticket outside the Queue, its accepted candidate and the roster's answer for it. */
export interface Accepted {
  ticket: Ticket;
  build: Run;
  roster: Roster;
}

/**
 * The accepted Tickets queue/claim may admit once a device reports its policy
 * again: those admissible now, and those that only the policies the devices
 * reported last rule out (a claim replaces its device's policy before it
 * admits).
 */
export function admissibleTx(c: Database, project: string, now: number): Accepted[] {
  return acceptedTx(c, project, now).filter(
    ({ roster: r }) => "agent" in r || r.why === "no_profile",
  );
}

function acceptedTx(c: Database, project: string, now: number): Accepted[] {
  const rows = c
    .query<{ id: string; build: string }, []>(
      `SELECT t.id AS id,b.id AS build FROM work_tickets t
            JOIN work_runs b ON b.id=t.accepted_candidate_id
            WHERE t.state='accepted' AND t.queue_hold=0
              AND t.waits IS NOT 'lead' AND NOT EXISTS(
                SELECT 1 FROM work_requests r WHERE r.id=t.request_id AND r.origin IS NOT NULL)
            ORDER BY (SELECT max(seq) FROM work_log l WHERE l.item_kind='ticket'
                      AND l.item_id=t.id AND l.to_state='accepted' AND l.from_state<>'accepted'), t.id`,
    )
    .all();
  const found: Accepted[] = [];
  for (const { id, build } of rows) {
    const ticket = ticketTx(c, id);
    const b = runTx(c, build);
    if (ticket === null || b === null) throw notFound();
    // A Ticket of a Request that waits for its turn in a group does not enter the Queue yet.
    if (heldByGroupTx(c, ticket.request_id) !== null) continue;
    // Nor one of a base whose head's failed jobs are being rerun (a standing hold).
    if (ciRerunHold(c, b.repo, b.base, now) !== null) continue;
    found.push({ ticket, build: b, roster: roster(c, project, ticket, b, now) });
  }
  return found;
}

/** `by` (the roster's device agent) takes Ticket `id` at revision `rev` into the queue. Whether it did. */
export function queueAdmit(
  db: ProjectDb,
  id: string,
  rev: number,
  by: By,
  post: Post | null,
  max: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (projectPauseTx(tx) !== null) return false;
      const t = ticketTx(tx, id);
      if (t === null) throw notFound();
      const buildId = t.accepted_candidate_id;
      if (buildId === null || t.rev !== rev || t.state !== "accepted" || t.queue_hold) return false;
      // Waiting for the lead on a group-branch conflict: not before the branch is up to date.
      if (t.waits === "lead") return false;
      const b = runTx(tx, buildId);
      if (b === null) throw notFound();
      const request = requestTx(tx, t.request_id);
      if (request === null) throw notFound();
      if (
        request.cancel_pending ||
        request.state !== "building" ||
        request.origin !== null ||
        b.head_sha === null ||
        b.base_sha === null ||
        // An already-done candidate has no branch: the Queue only confirms it (queue-already-done.ts).
        (b.ref_name === null && !alreadyDone(b)) ||
        !currentBinding(tx, b.repo, b.repo_url, b.base) ||
        // The failed jobs of the base head are being rerun: no Ticket enters until that settles.
        ciRerunHold(tx, b.repo, b.base, by.now) !== null
      ) {
        return false;
      }
      const r = roster(tx, db.projectId, t, b, by.now);
      if (!("agent" in r) || r.agent !== by.actor) return false;
      if (heldByGroupTx(tx, request.id) !== null) return false;
      // A Ticket of a group lands on the group's branch (the group starts with its first one).
      const target = groupTargetTx(tx, request.id, by.now);
      tx.query(
        `INSERT INTO work_queue(ticket_id,accepted_rev,candidate_id,repo,url,branch,phase,current_rev,landing,
                                group_branch)
                VALUES (?1,?2,?3,?4,?5,?6,'waiting',?2+1,
                        (SELECT landing FROM work_ticket_landing WHERE ticket_id=?1),?7)`,
      ).run(id, rev, buildId, b.repo, b.repo_url, b.base, target);
      tx.query(
        "UPDATE work_tickets SET state='queue', waits=NULL, rev=rev+1, updated_at=?2 WHERE id=?1",
      ).run(id, by.now);
      const line = post === null ? null : lineTx(db, tx, post, null, max);
      report(tx, t, by, "queued", "queue", line);
      return true;
    }),
  );
}

function currentBinding(c: Database, name: string, url: string, branch: string): boolean {
  const r = repoTx(c, name);
  return r !== null && r.url === url && r.base === branch;
}

function unavailableReason(
  c: Database,
  project: string,
  q: Entry,
  t: Ticket,
  b: Run,
  now: number,
): string | null {
  if (!currentBinding(c, q.repo, q.url, q.branch))
    return "The repository binding changed before landing.";
  const r = roster(c, project, t, b, now);
  if ("agent" in r) return null;
  if (r.why === delegation.CONSENT_REQUIRED || r.why === REBUILD) return r.why;
  if (r.why === "no_profile") return "No Queue device allows the pinned check profile.";
  if (r.why === "no_group_device")
    return r.seat === undefined ? "No Queue device may act in this group." : ownerSeatText(r.seat);
  return "No live Queue device is enrolled for this repository.";
}
