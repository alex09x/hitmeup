/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The work of a planning Run around its agent (shape, lead, coordinator job;
// no Rust counterpart), from one of four places:
// - handed over: the agent its handover record names works (or has ended) in
//   the Run's scope folder; it is waited for, never started again, and nothing
//   in the folder is touched and no Git step is done before it ends;
// - preserved: the folder is checked against its resume record's manifest,
//   then the agent starts again in the same folder with the continue prompt,
//   or no agent runs when the result file already holds a whole result; a
//   folder that cannot continue moves untouched to the salvage folder as a
//   carry-over, and the Run fails with a text naming it;
// - a fresh Run with a carry-over of its purpose and subject: with the same
//   start, a copy of the saved folder becomes its folder and goes on as a
//   preserved Run does; otherwise its fresh scope gets a `carried` folder with
//   the saved files, which the prompt names;
// - a fresh Run.
// A preserve stops the agent cleanly, writes the resume record of what the Run
// wrote, and nothing more is done. A handover (Stop.handOver) stops waiting for
// the agent, which runs on detached: nothing in the folder is touched and no end
// is sent; the next worker adopts it (a resume record of an earlier preserve goes
// then: the handover record names the agent). After the agent the Run reads its
// result file as usual; every Run keeps its scope until its end is settled (the
// server may say at the end that the Run is gone: the scope is its carry-over).

import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { claimIdOf } from "./carry-kind.ts";
import { CARRIED, carried, reuseFolder, setAsideIn, takeCarry } from "./carry-over.ts";
import { HANDED_OVER } from "./runner-detach.ts";
import type { Done } from "./runner-exec.ts";
import type { Job } from "./runner-job.ts";
import {
  continuePlanPrompt,
  noteFilled,
  type PlanLayout,
  planKind,
  planSave,
  scopeOfRecord,
  unusablePlan,
} from "./runner-plan-layout.ts";
import {
  handedOverJob,
  keepSaved,
  keepsWork,
  noteHandedOver,
  PRESERVED,
  Preserved,
} from "./runner-preserve.ts";
import { noteStart, salvageRun, startOf } from "./runner-recover.ts";
import { closeDir, openDir, type Pinned } from "./runner-report.ts";
import { RESUME_FILE, type ResumeRecord, readResume } from "./saved-work.ts";

/** What a planning Run does around its agent. */
export interface PlanSteps<T> {
  /** The start of a fresh Run (the base commit it reads); an in-place Run asks for it only when its folder notes none. */
  start: () => Promise<string>;
  /** Before the Run folder is made again: what its removal needs. */
  restart?: () => void;
  /** Fill the fresh scope `scope` (the copy of the repository, the data files). */
  prepare: (scope: string, start: string) => Promise<void>;
  /** Start the agent in scope `scope` with `extra` in its prompt (`open`: the scope, pinned). */
  agent: (scope: string, extra: string, open: Pinned) => Promise<Done>;
  /** After the agent (`ran`; undefined when no agent ran here): the Run's end. */
  finish: (scope: string, ran: Done | undefined, start: string, open: Pinned) => Promise<T>;
  /** After the work, however it ended, before the scope is kept or dropped. */
  after?: (scope: string) => void;
}

/** Where a planning Run works, and how its agent goes on there. */
type Place =
  | { kind: "fresh"; scope: string; start: string; extra: string }
  | {
      kind: "again";
      scope: string;
      start: string | undefined;
      record: ResumeRecord;
      skip: boolean;
    };

/**
 * Check the folder `run` of preserved planning Run `job` against its resume
 * record. Throws the end of the Run when it cannot continue: the folder is
 * then in the salvage folder, untouched, and the text names it.
 */
export async function recoverPlan(
  job: Job,
  run: string,
  layout: PlanLayout,
): Promise<{ record: ResumeRecord; skip: boolean }> {
  const read = readResume(run);
  const why = await unusablePlan(run, read, layout);
  if (why === undefined && read.kind === "readable") {
    const record = read.record;
    const skip = record.agent_complete === true || layout.complete(scopeOfRecord(run, record));
    return { record, skip };
  }
  const reason = why ?? "its resume record cannot be used";
  if (job.j.salvage === undefined)
    throw new Error(`the Run cannot continue in its folder: ${reason}`);
  const start = read.kind === "readable" ? read.record.start_commit : null;
  const entry = salvageRun(job.j.salvage, job.handoff, claimIdOf(job.handoff), run, start, reason);
  throw new Error(
    `the Run cannot continue in its folder: ${reason}; the folder was moved untouched to the salvage folder ${entry.dir} as a carry-over of ${layout.noun}`,
  );
}

/** The place of a planning Run that is not handed over: preserved, a carry-over's, or fresh. */
async function placeOf<T>(job: Job, layout: PlanLayout, steps: PlanSteps<T>): Promise<Place> {
  const run = job.folder;
  if (job.j.resumed === true) {
    const { record, skip } = await recoverPlan(job, run, layout);
    const scope = scopeOfRecord(run, record);
    return { kind: "again", scope, start: record.start_commit ?? startOf(scope), record, skip };
  }
  const start = await steps.start();
  // The carry-over of the purpose and subject from an earlier Run on this worker state, taken
  // once; by its claim (a coordinator job's question and fence), so a later claim never gets
  // back the entry an earlier one took.
  const claim = claimIdOf(job.handoff);
  const carry =
    job.j.salvage === undefined
      ? undefined
      : await takeCarry(job.j.salvage, job.handoff, claim, start, undefined, planKind(layout));
  if (carry?.mode === "reuse") {
    await job.restart(steps.restart);
    reuseFolder(carry, run);
    const scope = scopeOfRecord(run, carry.record);
    return { kind: "again", scope, start, record: carry.record, skip: carry.skipAgent };
  }
  if (layout.restart) await job.restart(steps.restart);
  mkdirSync(run, { recursive: true });
  const scope = await job.fresh(layout.scope);
  await steps.prepare(scope, start);
  // What a writable copy holds as made: what the agent writes in it is told from it.
  noteFilled(layout, run, scope);
  // Noted for a worker that may adopt the agent: the folder then says what the Run started from.
  noteStart(scope, start);
  const extra = carry === undefined ? "" : await carried(join(scope, CARRIED), carry);
  return { kind: "fresh", scope, start, extra };
}

/**
 * Do the work of planning Run `job` of `layout` (see above): its end, from
 * `steps.finish`. A preserve throws Preserved with the work kept.
 */
export async function planWork<T>(job: Job, layout: PlanLayout, steps: PlanSteps<T>): Promise<T> {
  const run = job.folder;
  const adopted = job.j.adopted;
  let scope: string | undefined;
  let start: string | undefined;
  let complete = false;
  let open: Pinned | undefined;
  try {
    let ran: Done | undefined;
    if (adopted !== undefined) {
      scope = dirname(adopted.cwd);
      open = openDir(scope);
      // The start the folder notes (a base commit, a coordinator job's question digest), read
      // before the wait: a preserve or a lost claim during the wait saves the work with it.
      start = startOf(scope);
      // Waited for first: nothing in its folder is touched before the agent ends.
      ran = await job.adopt(adopted);
      if (ran.stopped === HANDED_OVER) throw noteHandedOver(job);
      complete = ran.ok();
      if (job.preserving) throw new Preserved();
      start ??= await steps.start();
    } else {
      const place = await placeOf(job, layout, steps);
      scope = place.scope;
      start = place.start;
      const skip = place.kind === "again" && place.skip;
      if (place.kind === "again" && !skip) setAsideIn(scope);
      open = openDir(scope);
      if (!skip) {
        if (job.preserving) throw new Preserved();
        const extra =
          place.kind === "again" ? continuePlanPrompt(layout, run, place.record) : place.extra;
        ran = await steps.agent(scope, extra, open);
        // Handed over: the agent runs on in this folder, and the next worker adopts it. The
        // resume record of an earlier preserve goes: the handover record names the agent now,
        // and the next worker adopts it instead of checking the folder against an old manifest.
        if (ran.stopped === HANDED_OVER) {
          if (place.kind === "again") rmSync(join(run, RESUME_FILE), { force: true });
          throw noteHandedOver(job);
        }
      }
      complete = ran === undefined || ran.ok();
      if (job.preserving) throw new Preserved();
      start ??= await steps.start();
    }
    return await steps.finish(scope, ran, start, open);
  } finally {
    if (open !== undefined) closeDir(open);
    // A handed-over Run's folder is its running agent's: nothing in it is touched,
    // and its kept record stays with no end for the next worker to adopt the agent.
    if (!handedOverJob(job)) {
      if (scope !== undefined) steps.after?.(scope);
      await settleScope(job, layout, { scope, start, complete });
    }
  }
}

/** Where a planning Run's work stood when it ended. */
interface Stand {
  scope: string | undefined;
  start: string | undefined;
  complete: boolean;
}

/**
 * Keep the scope of planning Run `job` once its work ended (not handed over):
 * a preserved Run keeps its folder whole, with its resume record. Decided
 * here, once: a preserve that comes later finds the Run's end made and delivers it.
 */
async function settleScope(job: Job, layout: PlanLayout, s: Stand): Promise<void> {
  const run = job.folder;
  if (keepsWork(job)) {
    const from = s.start ?? (s.scope === undefined ? undefined : startOf(s.scope)) ?? null;
    await keepSaved(
      job,
      run,
      s.scope === undefined
        ? "the Run had no folder yet"
        : planSave(job.handoff, layout, run, s.scope, from, s.complete, PRESERVED),
    );
  }
  // Otherwise the scope stays until the Run's end is settled, a fresh one too: the server
  // may say at the end that the Run is gone, and the scope is then its carry-over. A settled
  // Run's folder goes with its record (a coordinator job's once its reply is taken).
}
