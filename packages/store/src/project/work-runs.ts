/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run: one piece of work of one Runner on one Ticket (hitmeup-store
// project/work_runs.rs). This file says what a Run is and how one is
// claimed; work-run-end.ts how it is kept, reported, ended and expired.
//
// - A wake is a notice, never a claim. A Runner claims an open intent for a
//   Ticket at the revision it read; the claim, the Ticket's move to Running,
//   its line and its journal entry are one transaction.
// - Each claim gets the Ticket's next fence. Renew, report and end carry the
//   fence of their Run; a move of the Ticket by anyone else, or an expiry,
//   leaves that fence behind, and whatever a late Runner sends then changes
//   nothing.
// - A live enrollment authorizes local work. Peer work waits for consent.
// - A claim names what the machine's owner allowed: the repository by its
//   address and base, the check profile by its revision and digest. The
//   server checks them against what the project has NOW.
// - A claim has a key: the same key answers with the same Run while it holds
//   (a lost answer never makes two Runs).

import type { Database } from "bun:sqlite";
import { delegation } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { type Once, sameBytes } from "../ops.ts";
import { immediate } from "../tx.ts";
import { sessionLive } from "./agent-sessions.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { writeTx } from "./messages.ts";
import { PROJECT_PAUSED_WHY, projectPauseTx } from "./pause.ts";
import { atRev, type By, changedTx, logTx, type Post, requestTx, ticketTx } from "./work.ts";
import type { Claim } from "./work-claim-input.ts";
import { bind } from "./work-comment-outcomes.ts";
import { claimGuard, peerClaimed, peerRef } from "./work-delegate.ts";
import { INFRASTRUCTURE_NOTE } from "./work-dispatch.ts";
import { pin, pinned } from "./work-git-authors.ts";
import { reviewRoundsMaxTx } from "./work-review-cap.ts";
import { noteReviewPolicy } from "./work-review-policy.ts";
import { assignmentTx, ROLE_BUILDER, ROLE_REVIEWER } from "./work-run-assignment.ts";
import { liveTx } from "./work-run-end.ts";
import { WITHDRAWN_CLAIM } from "./work-run-withdraw.ts";
import { rule, senderTx } from "./work-sender.ts";
import { repoTx, runnerTx } from "./work-setup.ts";
import { journal, saveSource } from "./work-sources.ts";

export type { Allowed, Claim } from "./work-claim-input.ts";

/** A Run. */
export interface Run {
  id: string;
  ticket_id: string;
  /** `build`, `fix` or `review`. */
  purpose: string;
  fence: number;
  agent_id: string;
  session_id: string;
  device_id: string;
  /** Historical execution value, stored for the original receipt. */
  mode: string;
  machine: string | null;
  /** What it was handed: the Ticket's and its criteria's revisions. */
  ticket_rev: number;
  criteria_rev: number;
  repo: string;
  repo_url: string;
  base: string;
  profile: string;
  profile_rev: number;
  /** `claimed`, `done`, `failed`, `expired` or `retired`. */
  state: string;
  lease_until: number;
  base_sha: string | null;
  head_sha: string | null;
  /** The ref of its result. */
  ref_name: string | null;
  /** The builder's own words. */
  report: string | null;
  /** What the Runner measured (JSON). */
  facts: string | null;
  why: string | null;
  created_at: number;
  ended_at: number | null;
  /** The key its end came with (a repeat with it answers the same). */
  end_key: string | null;
  /** What its end did to its Ticket, as answered then (JSON). */
  outcome: string | null;
  end_digest: Uint8Array | null;
  family: string | null;
  candidate_id: string | null;
  verdict: string | null;
  /** The external review record of a review's end (JSON). */
  ocr: string | null;
  /** 1 when a build ended "already done": no commit of its own, base = head = the main head it checked. */
  already_done: number;
  /** The evidence of an already-done end (where the ask already is on main). */
  evidence: string | null;
  /** 1 for a rebase Run: a fix Run that only resolves a conflict with a base that moved on (no fix round). */
  rebase: number;
}

/** The functional role a Run's work rests on. */
export const runRole = (r: Run) => (r.purpose === "review" ? ROLE_REVIEWER : ROLE_BUILDER);

/** The state its Ticket is in while it holds. */
export const runTicketState = (r: Run) => (r.purpose === "review" ? "review" : "running");

export const RUN = `id, ticket_id, purpose, fence, agent_id, session_id, device_id, mode,
  machine, ticket_rev, criteria_rev, repo, repo_url, base, profile, profile_rev, state, lease_until,
  base_sha, head_sha, ref AS ref_name, report, facts, why, created_at, ended_at, end_key, outcome, end_digest,
  family, candidate_id, verdict, ocr, already_done, evidence, rebase`;

/** The Run with id `id`, inside the caller's transaction. */
export const runTx = (c: Database, id: string) =>
  c.query<Run, [string]>(`SELECT ${RUN} FROM work_runs WHERE id=?1`).get(id);

/** The device of session `session` of `agent`, if the session may act now. */
export function deviceTx(c: Database, agent: string, session: string, now: number): string | null {
  if (!sessionLive(c, session, agent, now)) return null;
  return (
    c
      .query<{ d: string }, [string, string]>(
        "SELECT device_id AS d FROM sessions WHERE id=?1 AND agent_id=?2",
      )
      .get(session, agent)?.d ?? null
  );
}

/** The Run with id `id`. */
export function workRun(db: ProjectDb, id: string): Run | null {
  return read(db, (c) => runTx(c, id));
}

/** The newest `limit` Runs of Ticket `ticketId`, the newest first. */
export function workRunsOf(db: ProjectDb, ticketId: string, limit: number): Run[] {
  return read(db, (c) =>
    c
      .query<Run, [string, number]>(
        `SELECT ${RUN} FROM work_runs WHERE ticket_id=?1 ORDER BY fence DESC LIMIT ?2`,
      )
      .all(ticketId, limit),
  );
}

/** A claim's key and the digest of what it asked. */
export interface ClaimKey {
  key: string;
  digest: Uint8Array;
}

/**
 * The Run a claim with `k` made, for the session that asks again: null when
 * the key made none. A Run that holds, asked for by the device that claimed
 * it, is returned; any other (ended, expired, another device) is
 * `run_gone`: the key is spent, and an old retry never takes new work.
 */
export function workClaimAgain(db: ProjectDb, by: By, sessionId: string, k: ClaimKey): Run | null {
  return read(db, (c) => replayedTx(c, db.projectId, by, sessionId, k));
}

/**
 * Claim Ticket `ticketId` (Ready, at `ifRev`) as `cl` says, with the line
 * `post`. A repeat of a claim that holds answers with its Run. `forbidden`:
 * the caller is no Runner here; `work_rule`: this Ticket is not for this
 * Runner; `stale`: the Ticket is not as read (taken, moved).
 */
export function workClaim(
  db: ProjectDb,
  ticketId: string,
  ifRev: number,
  cl: Claim,
  asked: By,
  post: Post,
): Once<Run> {
  // A refusal for a missing review policy keeps the note it wrote: the
  // transaction commits, then the refusal is thrown.
  let refused: StoreError | null = null;
  const out = write(db, (c) =>
    immediate(c, (tx): Once<Run> | null => {
      const by: By = { ...asked, now: clock(db) };
      const again = replayedTx(tx, db.projectId, by, cl.session_id, {
        key: cl.key,
        digest: cl.digest,
      });
      if (again !== null) return { replayed: { status: 200, response: again.id } };
      if (projectPauseTx(tx) !== null)
        throw new StoreError({ kind: "work_rule", message: PROJECT_PAUSED_WHY });
      const t = ticketTx(tx, ticketId);
      if (t === null) throw new StoreError({ kind: "not_found" });
      atRev(t.rev, ifRev);
      // The mode is the record's, never the caller's word.
      const device = deviceTx(tx, by.actor, cl.session_id, by.now);
      const runner = device === null ? null : runnerTx(tx, by.actor, device);
      if (runner === null) throw new StoreError({ kind: "forbidden" });
      const intent = tx
        .query<{ id: string; purpose: string; rebase: number }, [string, number, number]>(
          "SELECT id, purpose, rebase FROM work_dispatch WHERE ticket_id=?1 AND ticket_rev=?2 AND state='open' AND created_at<=?3",
        )
        .get(t.id, t.rev, by.now);
      // A Ticket that waits for a person is handed to no Runner, whatever
      // intent is on record for it.
      if (intent === null) throw new StoreError({ kind: "stale", rev: t.rev });
      const review = intent.purpose === "review";
      if (review && t.review_rounds >= reviewRoundsMaxTx(tx))
        throw rule("The cumulative review round limit is reached. A person decides.");
      const [from, to, role] = review
        ? ["review", "review", ROLE_REVIEWER]
        : ["ready", "running", ROLE_BUILDER];
      if (t.state !== from || (t.waits !== null && t.waits !== "no_runner")) {
        throw new StoreError({ kind: "stale", rev: t.rev });
      }
      const as: By = { ...by, role };
      senderTx(tx, db.projectId, t.chat_id, as, t.request_seq);
      const r = requestTx(tx, t.request_id);
      if (r === null) throw new StoreError({ kind: "not_found" });
      if (r.origin !== null) throw rule(delegation.CONSENT_REQUIRED);
      let inputs: ReturnType<typeof assignmentTx>;
      try {
        inputs = assignmentTx(tx, t, runner, intent.purpose, cl.allowed, cl.catalog_review);
      } catch (e) {
        if (!isKind(e, "review_policy_unavailable")) throw e;
        noteReviewPolicy(db, tx, t, post, as, cl.body_chars);
        refused = e;
        return null;
      }
      claimGuard(tx, t, intent.purpose);
      let author = null;
      if (review) author = inputs.candidate_id === null ? null : pinned(tx, inputs.candidate_id);
      // A repository without an author: the build commits as its machine's git config says, and
      // its end pins that identity.
      else author = repoTx(tx, inputs.repo)?.author ?? null;
      writeTx(db, tx, post.msg, [], post.recipients, post.limits);
      const fence =
        tx
          .query<{ fence: number }, [string, string, number, string, string]>(
            `UPDATE work_tickets SET state=?4, holder=?2, waits=NULL, fence=fence+1,
                   note=CASE WHEN note LIKE ?5 THEN NULL ELSE note END,
                   rev=rev+1, updated_at=?3 WHERE id=?1 RETURNING fence`,
          )
          .get(t.id, as.actor, as.now, to, `${INFRASTRUCTURE_NOTE}%`)?.fence ?? 0;
      tx.query("UPDATE work_dispatch SET state='claimed' WHERE id=?1").run(intent.id);
      tx.query(
        `INSERT INTO work_runs(id, ticket_id, purpose, fence, agent_id, session_id, device_id,
                   mode, machine, ticket_rev, criteria_rev, repo, repo_url, base, profile, profile_rev,
                   state, lease_until, claim_key, created_at, claim_digest, family, candidate_id, rebase)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,'claimed',?17,?18,?19,?20,?21,?22,?23)`,
      ).run(
        cl.run_id,
        t.id,
        intent.purpose,
        fence,
        as.actor,
        cl.session_id,
        runner.device_id,
        "plain",
        cl.machine,
        t.rev + 1,
        t.criteria_rev,
        inputs.repo,
        inputs.url,
        inputs.base,
        inputs.profile.name,
        inputs.profile.rev,
        as.now + cl.lease_ms,
        cl.key,
        as.now,
        cl.digest,
        runner.family,
        inputs.candidate_id,
        intent.purpose === "fix" ? intent.rebase : 0,
      );
      const name = peerRef(tx, r.id, cl.run_id);
      if (name !== null) {
        tx.query("UPDATE work_runs SET ref=?2 WHERE id=?1").run(cl.run_id, name);
        peerClaimed(tx, r.id, t.id, as.now);
      }
      if (intent.purpose === "fix") bind(tx, t.id, cl.run_id);
      if (author !== null) pin(tx, cl.run_id, author);
      saveSource(tx, {
        run: cl.run_id,
        kind: "ticket",
        item: t.id,
        agent: as.actor,
        device: runner.device_id,
        machine: cl.machine,
        mode: "plain",
        family: runner.family,
        provider: cl.provider,
        at: as.now,
      });
      logTx(
        tx,
        "ticket",
        t.id,
        t.rev + 1,
        "claimed",
        as.actor,
        [from, to],
        `run ${cl.run_id}`,
        post.msg.id,
        as.now,
      );
      journal(tx, t.id, t.rev + 1, cl.run_id);
      changedTx(tx, "ticket", t.id, t.chat_id, to, t.rev + 1, as.now);
      const run = runTx(tx, cl.run_id);
      if (run === null) throw new StoreError({ kind: "not_found" });
      return { done: run };
    }),
  );
  if (refused !== null || out === null)
    throw refused ?? new StoreError({ kind: "review_policy_unavailable" });
  return out;
}

/** See workClaimAgain. */
function replayedTx(
  c: Database,
  projectId: string,
  by: By,
  session: string,
  k: ClaimKey,
): Run | null {
  const made = c
    .query<Run, [string, string]>(`SELECT ${RUN} FROM work_runs WHERE agent_id=?1 AND claim_key=?2`)
    .get(by.actor, k.key);
  if (made === null) {
    const withdrawn = c
      .query("SELECT 1 FROM operations WHERE principal=?1 AND endpoint=?2 AND key=?3")
      .get(by.actor, WITHDRAWN_CLAIM, k.key);
    if (withdrawn !== null) throw new StoreError({ kind: "run_gone" });
    return null;
  }
  if (deviceTx(c, by.actor, session, by.now) !== made.device_id)
    throw new StoreError({ kind: "run_gone" });
  const live = liveTx(c, made.id, by.now);
  if (live === null) throw new StoreError({ kind: "run_gone" });
  senderTx(
    c,
    projectId,
    live.ticket.chat_id,
    { ...by, role: runRole(live.run) },
    live.ticket.request_seq,
  );
  const digest = c
    .query<{ d: Uint8Array | null }, [string]>(
      "SELECT claim_digest AS d FROM work_runs WHERE id=?1",
    )
    .get(live.run.id)?.d;
  if (digest === null || digest === undefined) throw new StoreError({ kind: "run_gone" });
  if (!sameBytes(digest, k.digest)) throw new StoreError({ kind: "idempotency_key_reused" });
  return live.run;
}
