/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a Run is kept and ended by its Runner (hitmeup-store
// project/work_run_end.rs). How the server takes one away (expiry, a
// revoked device) is work-run-retire.ts.
//
// Every operation names the Run and its fence, and counts only while the Run
// is LIVE, checked in the operation's own transaction: it is `claimed` and
// renewed in time; its device may still run; its Ticket is at the Run's
// fence; the caller is a live session of the device that claimed it; the
// agent may still work on the Ticket. Anything else is `run_gone`: the
// Runner stops, and nothing on the board moves.
//
// - renew: the claim holds a while longer. A renewal by an agent that may
//   not work on the Ticket any more ends the Run there.
// - end: the Runner's facts and the agent's report. Green: the Ticket goes
//   to Review. Not green, or failed: back to Ready for another try, counted;
//   after MAX_FAILED in a row it waits for the lead. Ask (work-run-ask.ts):
//   the Run asks a linked project; the Ticket waits for the ask, and the end
//   counts as no failure and uses no fix round. Unchanged (work-resubmit.ts):
//   a fix round that changed no code sends the same candidate back to Review.
//   Already done (work-already-done.ts): a build that changed nothing because
//   main has it goes to Review with its evidence, no failure counted.
//   The end has a key, and
//   what it did is kept with the Run: a repeat answers as the first did.

import type { Database } from "bun:sqlite";
import { delegation, review as reviewProto } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import type { Once } from "../ops.ts";
import { immediate } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { openFailedBuildsTx } from "./lead-failed-builds.ts";
import { writeTx } from "./messages.ts";
import { followUpTx } from "./review-followup.ts";
import { type By, changedTx, logTx, type Post, type Ticket, ticketTx } from "./work.ts";
import { checkAlreadyDone } from "./work-already-done.ts";
import { finish as finishComments } from "./work-comment-outcomes.ts";
import { finishRun, liveGuard, verifyHead } from "./work-delegate.ts";
import { pinBuilt } from "./work-git-authors.ts";
import { retryInfrastructure } from "./work-infrastructure.ts";
import { finishReview } from "./work-review.ts";
import { endRunAskTx } from "./work-run-ask.ts";
import { retireRunTx } from "./work-run-retire.ts";
import { type End, type EndLines, endAgain, routeTx, type Said } from "./work-run-route.ts";
import { deviceTx, type Run, runRole, runTicketState, runTx } from "./work-runs.ts";
import { rule, senderTx } from "./work-sender.ts";
import { runnerTx } from "./work-setup.ts";
import { journal } from "./work-sources.ts";

export type { End, EndLines, Said, VerdictOutcome } from "./work-run-route.ts";

/** Failed Runs in a row after which a Ticket waits for the lead (`waits='lead'`). */
export const MAX_FAILED = 3;

const gone = () => new StoreError({ kind: "run_gone" });

/** Whether `facts` say the full base diff of a conflict is unavailable (an explicit null, or an incomplete diff). */
export function conflictUnavailable(c: Database, facts: string | null): boolean {
  return (
    c
      .query<{ x: number }, [string | null]>(
        `SELECT coalesce(json_type(?1,'$.conflicts')='null',0)
           OR EXISTS(SELECT 1 FROM json_each(?1,'$.conflicts') d
                     WHERE json_type(d.value,'$.diff')='null') AS x`,
      )
      .get(facts)?.x === 1
  );
}

/** The Run `id` if it is live at `now` (see the module), with its Ticket. */
export function liveTx(c: Database, id: string, now: number): { run: Run; ticket: Ticket } | null {
  const run = runTx(c, id);
  if (run === null || run.state !== "claimed" || run.lease_until < now) return null;
  if (runnerTx(c, run.agent_id, run.device_id) === null) return null;
  const t = ticketTx(c, run.ticket_id);
  if (t === null) throw new StoreError({ kind: "not_found" });
  liveGuard(c, run, t);
  return t.state === runTicketState(run) && t.fence === run.fence ? { run, ticket: t } : null;
}

/** A line refused for these reasons is left out: the change it tells of still happens. */
const REFUSED = ["rate_limited", "inbox_full", "fanout_exceeded", "directory_changed"] as const;

/**
 * Write the line `post` (saying `body` instead, when given) if it can be
 * written; its id. A line that is refused (the sender's rate, a full inbox)
 * is left out and the change it tells of still happens: the journal entry
 * is the record.
 */
export function lineTx(
  db: ProjectDb,
  tx: Database,
  post: Post,
  body: string | null,
  max: number,
): string | null {
  let text = body ?? post.msg.body;
  const chars = [...text];
  if (chars.length > max)
    text = `${chars
      .slice(0, Math.max(max - 1, 0))
      .join("")
      .trimEnd()}…`;
  const msg = { ...post.msg, body: text };
  tx.run("SAVEPOINT work_line");
  try {
    writeTx(db, tx, msg, [], post.recipients, post.limits);
    tx.run("RELEASE work_line");
    return msg.id;
  } catch (e) {
    if (!REFUSED.some((k) => isKind(e, k))) throw e;
    tx.run("ROLLBACK TO work_line; RELEASE work_line");
    return null;
  }
}

/** Keep Run `id` (fence `fence`) for `leaseMs` more, as session `sessionId` of `asked` asks; the time it holds until. */
export function workRenewRun(
  db: ProjectDb,
  id: string,
  fence: number,
  sessionId: string,
  leaseMs: number,
  asked: By,
): number {
  let ended = false;
  const until = write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const live = liveTx(tx, id, by.now);
      if (live === null) throw gone();
      const { run, ticket: t } = live;
      const device = deviceTx(tx, by.actor, sessionId, by.now);
      if (run.fence !== fence || run.agent_id !== by.actor || device !== run.device_id)
        throw gone();
      const as: By = { ...by, role: runRole(run) };
      // The agent may not work on this Ticket any more: the Run ends here, not at its next claim.
      try {
        senderTx(tx, db.projectId, t.chat_id, as, t.request_seq);
      } catch (e) {
        if (!isKind(e, "forbidden") && !isKind(e, "work_rule")) throw e;
        const how = {
          state: "retired",
          event: "run_retired",
          why: "its agent may not work on this Ticket any more",
          count: false,
          actor: as.actor,
        };
        retireRunTx(db, tx, run, how, null, as.now);
        ended = true;
        return 0;
      }
      const at = as.now + leaseMs;
      tx.query("UPDATE work_runs SET lease_until=?2, session_id=?3 WHERE id=?1").run(
        id,
        at,
        sessionId,
      );
      return at;
    }),
  );
  if (ended) throw gone();
  return until;
}

/** The base, head and ref an end names (an already-done end: the main head it checked, no ref). */
function shas(end: End) {
  if (end.kind === "result") return { base: end.base_sha, head: end.head_sha, ref: end.ref_name };
  if (end.kind === "already_done") return { base: end.head_sha, head: end.head_sha, ref: null };
  return { base: null, head: null, ref: null };
}

/**
 * End Run `id` (fence `fence`) as `end` says. A repeat with the same key
 * answers with the Run as it ended then. A Run that is not live keeps what
 * its own device sent (for a person to look at) and is `run_gone`.
 */
export function workEndRun(
  db: ProjectDb,
  id: string,
  fence: number,
  said: Said,
  given: End,
  asked: By,
  givenLines: EndLines,
): Once<Run> {
  let late = false;
  const out = write(db, (c) =>
    immediate(c, (tx): Once<Run> | null => {
      let end = given;
      let lines = givenLines;
      const by: By = { ...asked, now: clock(db) };
      const run = runTx(tx, id);
      if (run === null || run.agent_id !== by.actor) throw new StoreError({ kind: "not_found" });
      if (endAgain(tx, run, fence, said, by))
        return { replayed: { status: 200, response: run.id } };
      // Only the device that claimed it says how it ended.
      if (run.fence !== fence || deviceTx(tx, by.actor, said.session_id, by.now) !== run.device_id)
        throw gone();
      const review = run.purpose === "review";
      if (
        (review && (end.kind === "result" || end.kind === "ask" || end.kind === "unchanged")) ||
        (!review && end.kind === "review")
      ) {
        throw rule("This payload does not match the Run's purpose.");
      }
      if (
        (end.kind === "result" || end.kind === "review") &&
        ![end.base_sha, end.head_sha].every((s) => delegation.sha(s))
      ) {
        throw new StoreError({
          kind: "invalid",
          message: "A result needs full base and head commit ids.",
        });
      }
      if (end.kind === "already_done") checkAlreadyDone(tx, run, end);
      if (end.kind === "unchanged" && !delegation.sha(end.head_sha)) {
        throw new StoreError({
          kind: "invalid",
          message: "An unchanged end needs the full head commit id of the candidate.",
        });
      }
      const green = end.kind === "result" && end.green;
      let why = "why" in end ? end.why : null;
      const facts = end.kind === "result" ? end.facts : null;
      const { base, head, ref } = shas(end);
      const live = liveTx(tx, id, by.now);
      if (live === null || live.run.fence !== fence) {
        if (end.kind === "review") throw gone();
        // Late: kept with the Run, and nothing moves.
        tx.query(
          `UPDATE work_runs SET base_sha=COALESCE(base_sha, ?2),
                       head_sha=COALESCE(head_sha, ?3), ref=COALESCE(ref, ?4),
                       facts=COALESCE(facts, ?5), why=COALESCE(why, ?6),
                       report=COALESCE(report, ?7)
                     WHERE id=?1 AND end_key IS NULL`,
        ).run(id, base, head, ref, facts, why, said.report);
        routeTx(tx, id, said.route);
        late = true;
        return null;
      }
      const t = live.ticket;
      const as: By = { ...by, role: runRole(run) };
      senderTx(tx, db.projectId, t.chat_id, as, t.request_seq);
      if (end.kind === "ask") {
        if (said.answers.length > 0) {
          throw new StoreError({
            kind: "invalid",
            message: "Only a completed build answers the comments.",
          });
        }
        const refused =
          lines.post === null
            ? "The thread of this Ticket cannot be written, so the ask cannot be made."
            : endRunAskTx(db, tx, t, run, end, said, as, lines.post);
        if (refused === null) {
          const done = runTx(tx, id);
          if (done === null) throw new StoreError({ kind: "not_found" });
          return { done };
        }
        // An ask that cannot be made is a failed Run that says why (and counts as one).
        why = refused;
        end = { kind: "failed", why };
        if (lines.post !== null) {
          const body = `${t.code}#${t.n}: Running → Ready. Run ${id.slice(0, 8)} failed: ${refused}`;
          lines = { ...lines, post: { ...lines.post, msg: { ...lines.post.msg, body } } };
        }
      }
      if (base !== null && head !== null) verifyHead(tx, run, t, base, head);
      // A build of a repository without an author: the identity it committed with is the candidate's.
      if (end.kind === "result") pinBuilt(tx, id, end.author);
      let [state, waits, explain, verdict] =
        end.kind === "infrastructure"
          ? retryInfrastructure(tx, t, run, end, as.now)
          : finishReview(tx, db.projectId, t, run, end, green, as.now);
      if (end.kind === "result" && said.answers.some((a) => a.disposition === "not_done")) {
        waits = true;
        explain = "An open comment was not done. A person decides.";
        state = "review";
        tx.query(
          "UPDATE work_dispatch SET state='retired',ended_at=?2 WHERE ticket_id=?1 AND state IN ('open','claimed')",
        ).run(t.id, as.now);
        tx.query("UPDATE work_tickets SET state='review',waits='person' WHERE id=?1").run(t.id);
      }
      // Builds with no green result in a row: the lead gets a Run, in this transaction.
      if (run.purpose !== "review" && state === "ready" && waits) {
        const ending = {
          id,
          state: end.kind === "failed" ? "failed" : "done",
          why,
          report: said.report,
        };
        openFailedBuildsTx(tx, t, ending, as.actor, as.now);
      }
      // An unchanged end keeps the candidate's own result with the Run.
      const kept = end.kind === "unchanged" ? runTx(tx, t.fix_source_id ?? "") : null;
      const body =
        explain !== null && lines.post !== null ? `${lines.post.msg.body} ${explain}` : null;
      const stuck = body ?? (state === "ready" && waits ? lines.stuck_body : null);
      const line = lines.post === null ? null : lineTx(db, tx, lines.post, stuck, lines.body_chars);
      let runState = "done";
      if (end.kind === "failed") runState = "failed";
      if (end.kind === "infrastructure") runState = "retired";
      // What it did, as JSON (both values are words of this code).
      const saidWaits = waits ? (ticketTx(tx, t.id)?.waits ?? "person") : null;
      const outcome = `{"ticket_state":"${state}","waits":${saidWaits === null ? "null" : `"${saidWaits}"`}}`;
      tx.query(
        `UPDATE work_runs SET state=?2, base_sha=?3, head_sha=?4, ref=?5, facts=?6, why=?7,
                   end_key=?8, ended_at=?9, report=?10, outcome=?11, end_digest=?12, verdict=?13, ocr=?14,
                   candidate_id=COALESCE(?15, candidate_id), already_done=?16, evidence=?17
                 WHERE id=?1`,
      ).run(
        id,
        runState,
        kept?.base_sha ?? base,
        kept?.head_sha ?? head,
        kept?.ref_name ?? ref,
        kept?.facts ?? facts,
        why,
        said.key,
        as.now,
        said.report,
        outcome,
        said.digest,
        verdict,
        end.kind === "review" ? (end.ocr ?? null) : null,
        kept?.id ?? null,
        end.kind === "already_done" ? 1 : 0,
        end.kind === "already_done" ? end.evidence.trim() : null,
      );
      routeTx(tx, id, said.route);
      if (end.kind === "result") finishComments(tx, "ticket", t.id, id, as, said.answers);
      else if (said.answers.length > 0) {
        throw new StoreError({
          kind: "invalid",
          message: "Only a completed build answers the comments.",
        });
      }
      logTx(
        tx,
        "ticket",
        t.id,
        t.rev + 1,
        "run_ended",
        as.actor,
        [runTicketState(run), state],
        `run ${id}`,
        line,
        as.now,
      );
      changedTx(tx, "ticket", t.id, t.chat_id, state, t.rev + 1, as.now);
      journal(tx, t.id, t.rev + 1, id);
      const done = runTx(tx, id);
      if (done === null) throw new StoreError({ kind: "not_found" });
      if (end.kind !== "infrastructure")
        finishRun(db, tx, t, done, green || kept !== null, waits, as, lines.post);
      if (end.kind === "review") {
        // Some older verdicts are plain text. Only structured nonblocking remarks open work;
        // a repeated remark of this Run is recorded once (work_review_followups).
        const v = reviewProto.storedVerdict(verdict);
        for (const remark of v === null ? [] : reviewProto.followUps(v)) {
          followUpTx(
            db,
            tx,
            {
              key: `ticket:${run.id}`,
              label: `${t.code}#${t.n}`,
              request: t.request_id,
              chat: t.chat_id,
              profile: t.profile,
              ticket: t.id,
            },
            remark,
            as.actor,
            as.now,
          );
        }
      }
      return { done };
    }),
  );
  if (late || out === null) throw gone();
  return out;
}
