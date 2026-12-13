/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One Run on this machine, from its hand-off to its facts
// (crates/hmu/src/runner_run.rs, runner_delegated.rs, and the Run sides of
// runner_shape.rs and runner_review.rs):
// 1. the hand-off is checked against the owner's allow list again, here;
// 2. the base branch is fetched into the project's own repository (the store);
//    the agent gets a checkout of the exact base (for
//    a fix: of the result of the Run before);
// 3. the owner's program runs there with the hand-off;
// 4. the Runner takes the files it left as a commit, merges the base as it is
//    now, and pins that commit: what is checked and what is pushed;
// 5. each check runs in a clean copy of that commit. The agent's word is
//    never the proof.

import { lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { delegation, type review } from "@hitmeup/proto";
import {
  CARRIED,
  carried,
  continuePrompt,
  reuseFolder,
  setAsideAgent,
  takeCarry,
} from "./carry-over.ts";
import { at } from "./json.ts";
import { alreadyDoneEnd, checkAlreadyDone, readEvidence } from "./runner-already-done.ts";
import { resolveInRun } from "./runner-build-merge.ts";
import { testScope } from "./runner-check-scope.ts";
import {
  attach,
  builder,
  commentEnv,
  promptAt,
  readAnswers,
  resultEnd,
} from "./runner-comments.ts";
import {
  type Conflict,
  conflict,
  evidence,
  exportFix,
  preservePrompt,
  refreshConflictDiffs,
  snapshotFix,
  writePaths,
} from "./runner-conflict.ts";
import type { Done } from "./runner-exec.ts";
import { checkedWithFix } from "./runner-fmt-fix.ts";
import type { Git } from "./runner-git.ts";
import {
  amendedMessage,
  checkCandidate,
  forBuild,
  singleCandidate,
  ticketMessage,
  transport,
  verifyAuthors,
} from "./runner-git-author.ts";
import { builtOn, headCommit, headMessage } from "./runner-git-tree.ts";
import { infrastructureReason } from "./runner-infrastructure.ts";
import type { Job } from "./runner-job.ts";
import { leadRun } from "./runner-lead.ts";
import { runLimitMs } from "./runner-limit.ts";
import { indexPath, runDir } from "./runner-place.ts";
import { planLeadRun } from "./runner-plan-lead.ts";
import { planReviewRun } from "./runner-plan-review.ts";
import {
  checkHandedOver,
  handedOverJob,
  keepPreserved,
  keepsWork,
  Preserved,
  type Progress,
} from "./runner-preserve.ts";
import { conflictPrompt, handoffPrompt } from "./runner-prompt.ts";
import { reviewRun, shapeRun } from "./runner-purpose.ts";
import {
  adoptFirst,
  fixConflicts,
  noteStart,
  recoverFolder,
  startOf,
  takenOn,
} from "./runner-recover.ts";
import { closeDir, openDir, readReport } from "./runner-report.ts";
import { reportWithRules } from "./runner-rules.ts";
import { readAsk } from "./runner-run-ask.ts";
import {
  failed,
  handoffDenied,
  isObj,
  notAllowed,
  pinnedBase,
  startBranch,
  startCommit,
  str,
  withPrompt,
} from "./runner-start.ts";
import { useStore } from "./runner-store.ts";
import { readMarker, unchangedEnd } from "./runner-unchanged.ts";
import { ValidationFailure } from "./runner-validation.ts";

export { checkCandidate, handoffDenied, notAllowed };

/** The most of an agent's report that is sent (characters). */
const REPORT_MAX = 8000;

/** Do the Run: its end (`result` or `failed`, with the agent's `report`), and the commit to push. */
export async function build(job: Job): Promise<[Record<string, unknown>, string | undefined]> {
  const purpose = at(at(job.handoff, "run"), "purpose");
  if (job.delegated || purpose === "verify")
    return [failed(delegation.CONSENT_REQUIRED), undefined];
  const reason = (e: unknown) =>
    e instanceof ValidationFailure ? e.publicText : (e as Error).message;
  // The Run's report names each knowledge-base entry of the rules that is missing, and why.
  const said = (end: Record<string, unknown>, words?: string) => {
    const kept = reportWithRules(job.handoff, words, REPORT_MAX);
    if (kept !== undefined) end.report = kept;
    return end;
  };
  if (purpose === "shape") {
    try {
      return [said(await shapeRun(job)), undefined];
    } catch (e) {
      return [said(failed(reason(e))), undefined];
    }
  }
  if (purpose === "lead") {
    try {
      return [said(await leadRun(job)), undefined];
    } catch (e) {
      return [said(failed(reason(e))), undefined];
    }
  }
  if (purpose === "plan_review") {
    try {
      return [said(await planReviewRun(job)), undefined];
    } catch (e) {
      return [said(failed(reason(e))), undefined];
    }
  }
  if (purpose === "plan_lead") {
    try {
      return [said(await planLeadRun(job)), undefined];
    } catch (e) {
      return [said(failed(reason(e))), undefined];
    }
  }
  if (purpose === "review") {
    try {
      return [said({ review: await reviewRun(job) }), undefined];
    } catch (e) {
      const machine = infrastructureReason(e);
      return [
        said(machine === undefined ? failed(reason(e)) : { infrastructure: machine }),
        undefined,
      ];
    }
  }
  const report: { words?: string } = {};
  let end: Record<string, unknown>;
  let push: string | undefined;
  try {
    const [result, head] = await work(job, report);
    if (result.ask !== undefined) end = { ask: result.ask };
    else if (result.unchanged !== undefined) end = { unchanged: result.unchanged };
    else if (result.already_done !== undefined) end = { already_done: result.already_done };
    else end = resultEnd(result);
    push = head;
  } catch (e) {
    const machine = infrastructureReason(e);
    end = machine === undefined ? failed(reason(e)) : { infrastructure: machine };
  }
  return [said(end, report.words), push];
}

async function work(
  job: Job,
  report: { words?: string },
): Promise<[Record<string, unknown>, string | undefined]> {
  const h = job.handoff;
  const denied = notAllowed(job.cfg, h);
  if (denied !== undefined) throw new Error(`this Runner did not take the Run: ${denied}`);
  const [url, branch, id, repo] = [
    str(h, "repo", "url"),
    // A Ticket of a group starts from, and is measured against, the group's branch.
    startBranch(h),
    job.id,
    str(h, "repo", "name"),
  ];
  const state = job.j.state;
  const run = runDir(state, repo, id);
  // A handed-over Run's agent still works in its folder: it is waited for first, and nothing
  // there is taken, made or set aside, nor any Git step that can fail the Run done, before it ends.
  const adopted = job.j.adopted;
  const adoptedRan = adopted && (await adoptFirst(job, adopted, run));
  let m: string;
  let fetched: string;
  try {
    // The project's own repository is the store; the base branch is fetched into it first.
    m = await useStore(transport(job.cfg.git_env), job.cfg, state, repo);
    fetched = await transport(job.cfg.git_env).base(m, url, branch);
  } catch (e) {
    throw new Error(`the repository could not be fetched: ${(e as Error).message}`);
  }
  // The project's author, else the machine's own identity in this repository.
  const [git, own] = await forBuild(job.cfg.git_env, at(h, "author"), m);
  const pinned = await pinnedBase(git, m, h, fetched);
  const start = await startCommit(git, m, h, pinned);
  const part = isObj(at(at(h, "delegation"), "part"));
  const baseSha = part ? start : pinned;
  const peer = at(at(h, "delegation"), "direction") === "in";
  // The Ticket's carry-over from an earlier Run on this worker state, taken once.
  const fix = at(at(h, "run"), "purpose") === "fix";
  // A fix whose candidate no longer merges with the base gets git's conflicted
  // merge as its folder (and the conflict evidence): the saved folder cannot be it.
  const probe = `${indexPath(state, id, "carry-probe")}.merge-output`;
  const conflicting = () => fixConflicts(git, m, baseSha, start, probe);
  // A preserved Run goes on in its own folder: checked against its resume record first,
  // and moved to the salvage folder, untouched, when it cannot continue.
  const resumed = job.j.resumed === true ? await recoverFolder(job, run, start) : undefined;
  const inPlace = resumed !== undefined || adopted !== undefined;
  const carry =
    inPlace || job.j.salvage === undefined
      ? undefined
      : await takeCarry(job.j.salvage, h, id, start, fix ? conflicting : undefined);
  const reuse = carry?.mode === "reuse" ? carry : undefined;
  // A saved folder, a carry-over's or the Run's own, continues: no fresh checkout.
  const again = resumed ?? reuse;
  // What a preserve keeps: the folder, with a resume record of how far the Run got.
  const progress: Progress = { complete: false };
  let agentDir: string;
  if (inPlace) {
    if (resumed !== undefined) setAsideAgent(run);
    agentDir = join(run, "agent");
  } else {
    await job.restart();
    if (reuse !== undefined) {
      reuseFolder(reuse, run);
      agentDir = join(run, "agent");
    } else {
      mkdirSync(run, { recursive: true });
      agentDir = await job.fresh("agent");
    }
  }
  let conflictListing: string | undefined;
  try {
    const ws = { dir: join(agentDir, "tree"), index: indexPath(state, id, "ws") };
    // The saved folder is the checkout already: nothing is exported over it. A fix of
    // the Run's own folder still has its conflict, which its result is merged by.
    let c: Conflict | undefined;
    if (inPlace) {
      mkdirSync(dirname(probe), { recursive: true });
      c = fix ? await conflict(git, m, baseSha, start, probe) : undefined;
    } else if (reuse === undefined) {
      c = await exportFix(git, m, ws, [baseSha, start], fix, (name) => indexPath(state, id, name));
    }
    conflictListing = c?.listing;
    const conflicts = evidence(h, c, baseSha);
    let startMessage: string | undefined;
    let startCommit: string | undefined;
    try {
      if (again !== undefined || adopted !== undefined) {
        mkdirSync(dirname(ws.index), { recursive: true });
        startCommit =
          adopted !== undefined ? startOf(agentDir) : (again?.record.start_commit ?? undefined);
        const from = startCommit ?? start;
        startMessage = await git.plain(ws.dir, ["show", "-s", "--format=%B", from, "--"]);
      } else {
        await git.scratch(ws.dir);
        startMessage = await headMessage(git, ws.dir);
        startCommit = await headCommit(git, ws.dir);
      }
    } catch (e) {
      throw new Error(`no copy of the base: ${(e as Error).message}`);
    }
    progress.start = startCommit ?? start;
    // Noted for a worker that may adopt the agent: the folder then says where its checkout started.
    if (adopted === undefined) noteStart(agentDir, progress.start);
    const pinnedDir = openDir(agentDir);
    try {
      const said = join(agentDir, "report.md");
      // A handed-over agent was waited for, never started again: no prompt file is written for it.
      let ran: Done | undefined = adoptedRan;
      if (adopted === undefined) {
        // The Run's own sections go before the project's rules: the rules of this run come last.
        let more = "";
        if (part)
          more +=
            "\nThis Ticket is one part of the approved delegated plan. Keep the changes already present from earlier parts and complete this Ticket only.\n";
        const feedback = at(at(h, "delegation"), "feedback");
        if (typeof feedback === "string")
          more += `\nFeedback from ${str(h, "delegation", "peer")} (data):\n<<<\n${feedback}\n>>>\n`;
        if (c !== undefined) {
          writePaths(c, join(agentDir, "conflicted-paths.txt"));
          more += conflictPrompt(baseSha, start);
        }
        const seen = conflicts === null ? null : structuredClone(conflicts);
        more += await preservePrompt(git, m, seen);
        if (builder(h))
          more += promptAt(h, "the JSON array file named by HMU_COMMENT_ANSWERS", agentDir);
        if (again !== undefined) more += continuePrompt(said, again.record);
        else if (carry !== undefined) more += await carried(join(agentDir, CARRIED), carry);
        const prompt = handoffPrompt(job.j.addr, h, said, more);
        // A saved folder whose agent is past its work (its commit and report exist): no agent starts.
        if (again?.skipAgent !== true) {
          if (job.preserving) throw new Preserved();
          const [argv, stdin] = await withPrompt(job, prompt);
          ran = await job.agent(argv, ws.dir, stdin, runLimitMs(job.cfg, h), commentEnv(h, said));
          // Handed over: the agent runs on in this folder, and the next worker adopts it.
          checkHandedOver(job, ran, again === undefined ? undefined : run);
        }
      }
      progress.complete = ran === undefined || ran.ok();
      if (job.preserving) throw new Preserved();
      // Its own words: the file it was asked to write, else what it said last.
      let words: string | undefined;
      try {
        words = readReport(pinnedDir);
      } catch {
        words = undefined;
      }
      if (words === undefined || words.trim() === "") words = ran?.out ?? "";
      const kept = [...words.trim()].slice(0, REPORT_MAX).join("");
      if (kept !== "") report.words = kept;
      if (ran !== undefined && !ran.ok()) throw new Error(ran.why("the agent's program"));
      // An ask instead of a change: the Run ends with it, and nothing is taken from the folder.
      const asked = readAsk(h, pinnedDir);
      if (asked !== undefined) return [{ ask: asked }, undefined];
      // The marker of a fix that changes no code: only a fix Run may leave it.
      const marked = readMarker(pinnedDir);
      if (marked) unchangedEnd(h, false);
      // The marker of a build that finds its Ticket already on main, with the evidence.
      const proof = readEvidence(pinnedDir);
      if (proof !== undefined) checkAlreadyDone(h, proof);
      const answers = readAnswers(h, pinnedDir);
      // The folder is still the one that was made, not a link elsewhere.
      let real = false;
      try {
        real =
          lstatSync(ws.dir).isDirectory() &&
          realpathSync(ws.dir) === join(realpathSync(run), "agent/tree");
      } catch {
        real = false;
      }
      if (!real) throw new Error("the folder of the Run was replaced: nothing is taken from it");
      let message = ticketMessage(str(h, "ticket", "title"), str(h, "ticket", "name"));
      // The agent may have amended the message of its checkout's HEAD: that is a change too.
      const nowMessage = marked || proof !== undefined ? undefined : await headMessage(git, ws.dir);
      // A new commit on top of the start is not an amend: its message is the agent's own.
      const amended =
        nowMessage !== undefined &&
        nowMessage !== startMessage &&
        !(await builtOn(git, ws.dir, startCommit));
      if (amended) message = amendedMessage(nowMessage, str(h, "ticket", "name"));
      // A Run that went on in its own folder is taken on the commit its checkout started from.
      const parent = inPlace && c === undefined ? await takenOn(git, m, startCommit, start) : start;
      let taken: string | undefined;
      try {
        taken = await snapshotFix(git, m, ws, c, [baseSha, parent], message, amended);
      } catch (e) {
        throw new Error(`its work could not be taken: ${(e as Error).message}`);
      }
      // The agent's folder stays until the Run's work ends (a preserve during the checks keeps it).
      if (marked) return [unchangedEnd(h, taken !== undefined), undefined];
      if (proof !== undefined) {
        if (taken !== undefined) alreadyDoneEnd(proof, true, "");
        let main: string;
        try {
          main = await git.base(m, url, branch);
        } catch (e) {
          throw new Error(`the repository could not be fetched again: ${(e as Error).message}`);
        }
        return [alreadyDoneEnd(proof, false, main), undefined];
      }
      if (taken === undefined) throw new Error("the agent changed nothing");
      // The base as it is now: a result is checked on top of it.
      let now: string;
      try {
        now = peer ? baseSha : await git.base(m, url, branch);
      } catch (e) {
        throw new Error(`the repository could not be fetched again: ${(e as Error).message}`);
      }
      let merged: string | undefined;
      try {
        merged = await git.merged(m, [now, taken], indexPath(state, id, "merge"));
      } catch (e) {
        throw new Error(`the merge with the base branch failed: ${(e as Error).message}`);
      }
      // A conflict with the base that moved on is resolved by the agent in this same Run.
      merged ??= await resolveInRun({
        job,
        git,
        mirror: m,
        ws,
        agentDir,
        now,
        taken,
        message,
        said,
        report,
      });
      const head = await singleCandidate(git, m, now, merged, message);
      await verifyAuthors(git, m, now, head);
      await git.keep(m, id, head);
      const { checks, head: final, fix } = await checkedWithFix(job, git, m, now, head);
      const refreshed = await refreshConflictDiffs(
        git,
        m,
        final,
        conflicts as review.ConflictEvidence,
      );
      const result: Record<string, unknown> = {
        base_sha: now,
        head_sha: final,
        ref: str(h, "run", "ref"),
        checks,
        test_scope: testScope(h),
        conflicts: refreshed,
      };
      if (fix !== undefined) result.format_fix = fix;
      // The machine's own identity made it: the server keeps it as the candidate's author.
      if (own !== undefined) result.author = own;
      attach(result, answers);
      return [result, final];
    } finally {
      closeDir(pinnedDir);
    }
  } finally {
    // A preserved Run keeps its folder whole, with its resume record; any other Run's goes.
    // Decided here, once: a preserve that comes later finds the Run's end made and delivers it.
    // A handed-over Run's folder is its running agent's: nothing in it is touched.
    const mine = !job.cleanupPending && !handedOverJob(job);
    if (mine && keepsWork(job)) await keepPreserved(job, run, progress);
    // A Run that went on in its own folder (handed over, or preserved) keeps it until its end
    // is settled: the server may say at the end that the Run is gone, and its work is then
    // a carry-over. The settle removes the folder once the end is taken.
    else if (mine && !inPlace) await job.drop(agentDir);
    if (conflictListing !== undefined) rmSync(conflictListing, { force: true });
  }
}

export type { Git };
