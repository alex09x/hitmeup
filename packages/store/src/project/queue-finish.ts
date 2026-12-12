/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The steps of a claimed queue entry (hitmeup-store project/queue_finish.rs
// and queue_finish/observation.rs). A checked head can update the base only
// after its landing intent commits; what the remote shows then settles it.

import type { Database } from "bun:sqlite";
import { delegation } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { lookup, record } from "../ops.ts";
import { immediate } from "../tx.ts";
import { ciStop } from "./ci-base.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { conflictToLeadTx } from "./lead-conflict.ts";
import {
  authorize,
  type Caller,
  type Entry,
  entry,
  intent,
  type Key,
  keyRecord,
  LEASE_MS,
  landing,
  note as noteOf,
  report,
  stagingRef,
} from "./queue.ts";
import { confirmTx, mainMovedTx, stepFits } from "./queue-already-done.ts";
import { type GithubStep, githubApply, githubUnheld, isGithub } from "./queue-github.ts";
import { groupConflictTx } from "./queue-group-conflict.ts";
import { capability } from "./queue-policy.ts";
import { requestLine } from "./queue-request-line.ts";
import { type By, type Post, requestTx, type Ticket, ticketTx } from "./work.ts";
import { needsConsent } from "./work-delegate.ts";
import { openTx } from "./work-dispatch.ts";
import { limitTx } from "./work-fix-rounds.ts";
import { pin, pinned } from "./work-git-authors.ts";
import { conflictPaths, pathsNote } from "./work-rebase.ts";
import { buildReady } from "./work-review.ts";
import { conflictUnavailable, lineTx } from "./work-run-end.ts";
import { runTx } from "./work-runs.ts";
import { senderTx } from "./work-sender.ts";
import { repoTx } from "./work-setup.ts";
import { releaseDependents } from "./work-shape.ts";

export type Step =
  | { kind: "renew" }
  | { kind: "intent"; old: string; head: string; checks: string }
  | { kind: "recheck"; id: string; old: string; head: string; facts: string }
  | {
      kind: "red";
      why: string;
      manual: boolean;
      facts: string | null;
      /** The base did not merge into the group branch: the Ticket waits for the lead. */
      group?: { branch: string; paths: string[] };
    }
  | { kind: "unknown"; why: string | null }
  | { kind: "refused"; base: string; why: string }
  | { kind: "contained"; base: string }
  | { kind: "observed"; base: string; contains_head: boolean }
  // An accepted already-done candidate: main is at its head, or moved (queue-already-done.ts).
  | { kind: "confirm"; head: string }
  | { kind: "main_moved"; base: string }
  | GithubStep;

export interface Lines {
  ticket: Post | null;
  request: Post | null;
  max: number;
}

/** What a step did: the Ticket's state, the entry's phase, and the note for the thread. */
export type Applied = [state: string, phase: string, note: string | null];

const gone = () => new StoreError({ kind: "run_gone" });
const notFound = () => new StoreError({ kind: "not_found" });

export function held(q: Entry, device: string, fence: number, now: number): void {
  const ok =
    q.device === device &&
    q.fence === fence &&
    q.until !== null &&
    q.until > now &&
    ["checking", "landing", "unknown"].includes(q.phase);
  if (!ok) throw gone();
}

/** Before a landing intent: the entry still matches its Ticket, Request and repository binding. */
export function before(c: Database, q: Entry, t: Ticket): void {
  if (intent(q)) throw landing();
  const r = requestTx(c, t.request_id);
  if (r === null) throw notFound();
  const binding = repoTx(c, q.repo);
  if (needsConsent(c, t))
    throw new StoreError({ kind: "work_rule", message: delegation.CONSENT_REQUIRED });
  if (
    r.cancel_pending ||
    r.state !== "building" ||
    t.rev !== q.current_rev ||
    t.accepted_candidate_id !== q.candidate ||
    binding === null ||
    binding.url !== q.url ||
    binding.base !== q.branch
  ) {
    throw gone();
  }
}

/** Step entry `id` (fence `fence`) as `step` says; the reply (JSON), the same on a repeat of `key`. */
export function queueStep(
  db: ProjectDb,
  id: number,
  fence: number,
  caller: Caller,
  key: Key,
  step: Step,
  lines: Lines,
): string {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const now = clock(db);
      const q = entry(tx, id);
      if (q === null) throw notFound();
      const device = authorize(tx, caller, q.repo, q.url, q.branch, now);
      const endpoint = `queue:step:${id}`;
      const saved = lookup(tx, keyRecord(key, device, endpoint, ""), now);
      if (saved !== null) return saved.response;
      // A GitHub report already made changes nothing, and a note on a landed entry has no
      // lease to hold: neither moves the Ticket again (the Queue repeats after a restart).
      const quiet = isGithub(step) && githubUnheld(tx, q, step, device, fence);
      if (!quiet) held(q, device, fence, now);
      const t = ticketTx(tx, q.ticket);
      if (t === null) throw notFound();
      if (!quiet && t.state !== "queue") throw gone();
      const by: By = { actor: caller.agent, role: null, now };
      if (!(quiet && step.kind !== "folder_note") && !intent(q)) {
        senderTx(tx, db.projectId, t.chat_id, by, Math.min(t.request_seq, t.created_seq));
        const candidate = runTx(tx, q.candidate);
        if (candidate === null || capability(tx, device, candidate) !== true) throw gone();
      }
      if (!quiet) stepFits(tx, q, step);
      const pausing = step.kind === "refused" && q.refusals === 2;
      let applied: Applied;
      if (step.kind === "red" && step.group !== undefined) {
        before(tx, q, t);
        applied = groupConflictTx(tx, q, t, step.why, step.facts, step.group, by);
      } else applied = apply(tx, db.projectId, q, t, step, now);
      const [state, phase, note] = applied;
      if (note !== null) {
        const line =
          lines.ticket === null ? null : lineTx(db, tx, lines.ticket, noteOf(t, note), lines.max);
        if (pausing) {
          const updated = ticketTx(tx, t.id);
          if (updated === null) throw notFound();
          report(tx, updated, by, "queue_paused", state, line);
        } else report(tx, t, by, "queue_step", state, line);
      }
      if (!quiet && (state === "done" || state === "cancelled")) {
        releaseDependents(db, tx, t, by, lines.ticket, lines.max, state, null);
        requestLine(db, tx, t, by, lines, state);
      }
      const reply = tx
        .query<{ j: string }, [number, string, string]>(
          "SELECT json_object('state',?2,'phase',?3,'refusals',refusals,'problem',problem) AS j FROM work_queue WHERE id=?1",
        )
        .get(id, state, phase)?.j;
      if (reply === undefined)
        throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
      record(tx, keyRecord(key, device, endpoint, reply));
      return reply;
    }),
  );
}

function apply(
  c: Database,
  project: string,
  q: Entry,
  t: Ticket,
  step: Step,
  now: number,
): Applied {
  switch (step.kind) {
    case "renew": {
      if (!intent(q)) before(c, q, t);
      // The worker renews right before it pushes or merges. An entry with a landing intent
      // (not one whose result is unknown: its push may have happened) must not land on a base
      // that turned red since: it goes back to waiting, refusals unchanged, nothing is lost.
      // Tickets of the "fix main" Request are not held by a red state (ciStop): without them the
      // base could never turn green again. A rerun hold of the base head holds every Ticket.
      const red = q.phase === "landing" ? ciStop(c, q.repo, q.branch, t.request_id, now) : null;
      if (red !== null) {
        c.query(
          "UPDATE work_queue SET phase='waiting',device_id=NULL,lease_until=NULL WHERE id=?1",
        ).run(q.id);
        return ["queue", "waiting", `Not landing. ${red}`];
      }
      c.query("UPDATE work_queue SET lease_until=?2 WHERE id=?1").run(q.id, now + LEASE_MS);
      return ["queue", q.phase === "landing" || q.phase === "unknown" ? q.phase : "checking", null];
    }
    case "intent": {
      before(c, q, t);
      // The base turned red (or its head's failed jobs are rerun) while the candidate was
      // checked: the entry goes back to waiting.
      const red = ciStop(c, q.repo, q.branch, t.request_id, now);
      if (red !== null) {
        c.query(
          "UPDATE work_queue SET phase='waiting',device_id=NULL,lease_until=NULL WHERE id=?1",
        ).run(q.id);
        return ["queue", "waiting", `Not landing. ${red}`];
      }
      c.query(
        "UPDATE work_queue SET phase='landing',old_sha=?2,head_sha=?3,checks=?4 WHERE id=?1",
      ).run(q.id, step.old, step.head, step.checks);
      return ["queue", "landing", `Landing ${step.head} from base ${step.old}.`];
    }
    case "unknown": {
      if (!intent(q)) throw gone();
      c.query("UPDATE work_queue SET phase='unknown',problem=?2 WHERE id=?1").run(q.id, step.why);
      const fresh = q.phase !== "unknown" || step.why !== q.problem;
      const note = `Landing, result unknown. ${step.why ?? "The Queue will read the remote again."}`;
      return ["queue", "unknown", fresh ? note : null];
    }
    case "refused": {
      if (!intent(q) || q.old !== step.base) throw gone();
      const n = q.refusals + 1;
      c.query(
        `UPDATE work_queue SET phase='unknown',refusals=?2,problem=?3,
               current_rev=current_rev+(?2=3),
               lease_until=CASE WHEN ?2>=3 THEN NULL ELSE lease_until END WHERE id=?1`,
      ).run(q.id, n, step.why);
      if (n === 3)
        c.query("UPDATE work_tickets SET rev=rev+1,updated_at=?2 WHERE id=?1").run(t.id, now);
      const next = n >= 3 ? " A person decides when to retry." : "";
      return ["queue", "unknown", `The remote refused the update (${n} of 3). ${step.why}${next}`];
    }
    case "observed":
      if (!intent(q)) throw gone();
      return observed(c, q, t, step.base, step.contains_head, now);
    case "contained":
      return contained(c, q, t, step.base, now);
    case "red":
      return red(c, project, q, t, step.why, step.manual, step.facts, now);
    case "recheck":
      return recheck(c, project, q, t, step, now);
    case "confirm":
      return confirmTx(c, q, t, step.head, now);
    case "main_moved":
      return mainMovedTx(c, project, q, t, step.base, now);
    default:
      return githubApply(c, project, q, t, step, now);
  }
}

/**
 * The Queue refused the candidate; `facts` (its failed checks, its conflict) stay with the
 * entry. `begun`: its landing intent is already recorded (a GitHub landing refused later).
 */
export function red(
  c: Database,
  project: string,
  q: Entry,
  t: Ticket,
  why: string,
  asked: boolean,
  facts: string | null,
  now: number,
  begun = false,
): Applied {
  if (!begun) before(c, q, t);
  const build = runTx(c, q.candidate);
  if (build === null) throw notFound();
  const baseConflict = why === "The candidate conflicts with the current base.";
  // An unavailable base diff of a resolved conflict goes to the lead, not to a person.
  const unavailable = !asked && !baseConflict && conflictUnavailable(c, build.facts);
  const manual = asked || unavailable;
  // A conflict with a base that moved on first gets a short rebase Run, which is no fix round;
  // a result that was itself a rebase Run's goes the old way (a counted fix, or a person).
  const rebase = baseConflict && !asked && build.rebase === 0;
  const retry = rebase || (!manual && t.fix_round < limitTx(c));
  const state = retry ? "ready" : "review";
  const paths = pathsNote(conflictPaths(facts));
  let reason = why;
  if (baseConflict) {
    reason = `The base moved and the candidate conflicts with it.${paths}`;
    if (rebase) reason += " A rebase Run was started to resolve the conflict.";
    else if (build.rebase === 1) reason += " The rebase Run did not resolve it.";
    else reason += " Rebase on the current base and resolve the conflict.";
  }
  const detail =
    !retry && !manual
      ? `${reason} The fix round limit was reached. Cancel or supersede the Ticket.`
      : reason;
  c.query(
    "UPDATE work_queue SET phase='retired',lease_until=NULL,checks=coalesce(?2,checks) WHERE id=?1",
  ).run(q.id, facts);
  c.query(
    `UPDATE work_tickets SET state=?2,waits=?3,rev=rev+1,updated_at=?4,
                accepted_candidate_id=NULL, candidate_id=CASE WHEN ?5 THEN NULL ELSE candidate_id END,
                fix_source_id=CASE WHEN ?5 THEN ?6 ELSE fix_source_id END, fix_round=fix_round+?8,
                purpose=CASE WHEN ?5 THEN 'fix' ELSE purpose END, note=?7, failed_runs=0 WHERE id=?1`,
  ).run(
    t.id,
    state,
    retry ? null : "person",
    now,
    retry ? 1 : 0,
    q.candidate,
    detail,
    retry && !rebase ? 1 : 0,
  );
  if (retry) openTx(c, t.id, t.rev + 1, "fix", now, rebase);
  if (unavailable) {
    conflictToLeadTx(c, project, t, build.agent_id, now);
    return [state, "retired", `Queue refused the candidate. ${detail} ${ticketTx(c, t.id)?.note}`];
  }
  let next = "Three rounds used. A person decides.";
  if (rebase) next = "Ready for a rebase Run.";
  else if (retry) next = "Ready for a fix.";
  else if (manual) next = "A person decides.";
  return [state, "retired", `Queue refused the candidate. ${detail} ${next}`];
}

function recheck(
  c: Database,
  project: string,
  q: Entry,
  t: Ticket,
  step: { id: string; old: string; head: string; facts: string },
  now: number,
): Applied {
  before(c, q, t);
  const staged = stagingRef({ ...q, head: step.head });
  c.query(
    `INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
                 ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
                 claim_key,base_sha,head_sha,ref,facts,created_at,ended_at,family)
                SELECT ?2,ticket_id,'queue',?3,agent_id,session_id,device_id,'plain',
                 ?4,criteria_rev,repo,repo_url,base,profile,profile_rev,'done',?5,
                 ?2,?6,?7,?8,?9,?5,?5,family FROM work_runs WHERE id=?1`,
  ).run(q.candidate, step.id, t.fence + 1, t.rev + 1, now, step.old, step.head, staged, step.facts);
  const author = pinned(c, q.candidate);
  if (author !== null) pin(c, step.id, author);
  const build = runTx(c, step.id);
  if (build === null) throw notFound();
  c.query("UPDATE work_queue SET phase='retired',lease_until=NULL WHERE id=?1").run(q.id);
  c.query(
    "UPDATE work_tickets SET state='review',fence=fence+1,queue_hold=0,rev=rev+1,updated_at=?2 WHERE id=?1",
  ).run(t.id, now);
  buildReady(c, project, t, build, build.facts, now);
  return ["review", "retired", `The diff changed on the new base. Review candidate ${step.head}.`];
}

/** The candidate head is already in the base: Done, without checks or a Review. */
function contained(c: Database, q: Entry, t: Ticket, base: string, now: number): Applied {
  if (q.phase !== "checking" || intent(q)) throw gone();
  c.query("UPDATE work_queue SET phase='done',observed_sha=?2,lease_until=NULL WHERE id=?1").run(
    q.id,
    base,
  );
  finishTicket(c, t, "done", now);
  return ["done", "done", `Done. The base already contains the candidate, observed at ${base}.`];
}

/** What the remote base shows after a landing intent: landed, cancelled, or the base moved. */
function observed(
  c: Database,
  q: Entry,
  t: Ticket,
  base: string,
  contains: boolean,
  now: number,
): Applied {
  const head = q.head;
  if (head === null) throw gone();
  if (q.old === base && base !== head) {
    throw new StoreError({
      kind: "work_rule",
      message: "The original base still holds. Reconcile the exact recorded update.",
    });
  }
  if (base === head || contains) {
    c.query("UPDATE work_queue SET phase='done',observed_sha=?2,lease_until=NULL WHERE id=?1").run(
      q.id,
      base,
    );
    finishTicket(c, t, "done", now);
    return ["done", "done", `Done. The remote base contains ${head}, observed at ${base}.`];
  }
  const request = requestTx(c, t.request_id);
  if (request === null) throw notFound();
  if (q.cancel || request.cancel_pending) {
    c.query(
      "UPDATE work_queue SET phase='retired',observed_sha=?2,lease_until=NULL WHERE id=?1",
    ).run(q.id, base);
    finishTicket(c, t, "cancelled", now);
    return ["cancelled", "retired", "Cancelled. The remote base moved without this candidate."];
  }
  c.query(
    `UPDATE work_queue SET phase='waiting',old_sha=NULL,head_sha=NULL,observed_sha=?2,
        lease_until=NULL,device_id=NULL,refusals=0,problem=NULL WHERE id=?1`,
  ).run(q.id, base);
  return ["queue", "waiting", "The base moved. The Queue will rebuild and check the candidate."];
}

export function finishTicket(c: Database, t: Ticket, state: string, now: number): void {
  c.query("UPDATE work_tickets SET state=?2,waits=NULL,rev=rev+1,updated_at=?3 WHERE id=?1").run(
    t.id,
    state,
    now,
  );
}
