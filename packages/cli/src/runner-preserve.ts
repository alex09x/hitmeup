/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run that is preserved (Stop.preserve, no Rust counterpart): its
// agent's process group is stopped cleanly, its folder stays as the agent left
// it (the checkout, the report and every file it wrote), and the resume
// record of the saved-work layer is written into it: the start commit, the
// head commit, the manifest of the changed and untracked files with content
// hashes, the report file, and whether the agent had already ended its work.
// No end is sent and the Run's kept record stays, with no end. A shape Run, a
// lead Run and a coordinator job keep the files they wrote the same way, with
// no checkout (runner-plan-work.ts). A build Run handed over (Stop.handOver)
// stops waiting for its detached agent, touches nothing in its folder and
// sends no end: the next worker adopts the agent (runner-adopt.ts).

import { rmSync } from "node:fs";
import { join } from "node:path";
import { BUILD_REPORT, BUILD_TREE, ticketOf } from "./carry-over.ts";
import { at } from "./json.ts";
import type { Runner } from "./runner.ts";
import { HANDED_OVER } from "./runner-detach.ts";
import type { Done } from "./runner-exec.ts";
import type { Job } from "./runner-job.ts";
import * as kept from "./runner-state.ts";
import { RESUME_FILE, type ResumeRecord, type SaveInput, writeResume } from "./saved-work.ts";

/** Why a preserved Run's agent was stopped, and its build ended. */
export const PRESERVED = "the Run was preserved: its agent was stopped and its work kept";

/** Thrown inside a build Run when it is preserved: nothing more is done in its folder. */
export class Preserved extends Error {
  constructor() {
    super(PRESERVED);
  }
}

/**
 * How long a lane that hands its Run over may take after it let the agent go
 * (ms): for the agent's last activity and the last renewal together. The kept
 * and handover records stay whatever the server does in that time.
 */
export const HANDOVER_BUDGET_MS = 5_000;

/** Why a Run whose agent was handed over (Stop.handOver) sends no end. */
export const HANDED_OVER_RUN =
  "the Run was handed over: its agent runs on detached, named by its handover record";

/** Thrown inside a planning Run whose agent was handed over: nothing more is done in its folder. */
export class HandedOver extends Error {
  constructor() {
    super(HANDED_OVER_RUN);
  }
}

const released = new WeakSet<Job>();

/** Note that the agent of `job` was handed over: the Run sends no end and keeps its folder as it is. */
export function noteHandedOver(job: Job): HandedOver {
  released.add(job);
  return new HandedOver();
}

/** Whether the agent of `job` was handed over (see noteHandedOver). */
export const handedOverJob = (job: Job): boolean => released.has(job);

/**
 * Throw HandedOver when the wait for the agent of `job` ended because it was
 * let go (`ran`): the agent runs on detached. The resume record of an earlier
 * preserve in the Run folder `run` goes: the handover record names the agent
 * now, and the next worker adopts it instead of checking an old manifest.
 */
export function checkHandedOver(job: Job, ran: Done, run?: string): void {
  if (ran.stopped !== HANDED_OVER) return;
  if (run !== undefined) rmSync(join(run, RESUME_FILE), { force: true });
  throw noteHandedOver(job);
}

/** What a build Run had done when it was preserved. */
export interface Progress {
  /** The commit its checkout started from, once the checkout was made. */
  start?: string;
  /** The agent had ended its work well. */
  complete: boolean;
}

/** What saving the work of a preserved Run gave: its record, or why none was written. */
export type SaveOutcome = { record: ResumeRecord } | { failed: string };

const outcomes = new WeakMap<Job, SaveOutcome>();
const decided = new WeakMap<Job, boolean>();

/**
 * Whether build Run `job` keeps its work for a preserve, decided once where
 * its work ends: a preserve asked after that changes nothing, and the Run
 * delivers the end it reached (its folder went).
 */
export function keepsWork(job: Job): boolean {
  const was = decided.get(job);
  if (was !== undefined) return was;
  const now = job.preserving;
  decided.set(job, now);
  return now;
}

/** Whether build Run `job` ended its work without a preserve: its end stands. */
export const endedWork = (job: Job): boolean => decided.get(job) === false;

/** What saving the work of the preserved Run of `job` gave; undefined when it was not saved. */
export const savedOf = (job: Job): SaveOutcome | undefined => outcomes.get(job);

/**
 * Keep the work of preserved build Run `job` in its folder `run`: write its
 * resume record. The folder is never removed, even when the record cannot be
 * written (its checkout was not made yet, for example): saved work is never
 * discarded.
 */
export async function keepPreserved(job: Job, run: string, p: Progress): Promise<SaveOutcome> {
  if (p.start === undefined) return keepSaved(job, run, "the Run had no checkout yet");
  return keepSaved(job, run, {
    run_id: job.id,
    reason: PRESERVED,
    purpose: String(at(at(job.handoff, "run"), "purpose") ?? "build"),
    subject: ticketOf(job.handoff),
    start_commit: p.start,
    tree: BUILD_TREE,
    report: BUILD_REPORT,
    agent_complete: p.complete,
  });
}

/**
 * Keep the work of preserved Run `job` in its folder `run` with the resume
 * record `input`, or with none when `input` says why none can be written. The
 * folder is never removed: saved work is never discarded.
 */
export async function keepSaved(
  job: Job,
  run: string,
  input: SaveInput | string,
): Promise<SaveOutcome> {
  let out: SaveOutcome;
  if (typeof input === "string") out = { failed: input };
  else
    try {
      out = { record: await writeResume(run, input) };
    } catch (e) {
      out = { failed: (e as Error).message };
    }
  outcomes.set(job, out);
  return out;
}

/** Say what the preserve of kept Run `k` (done by `job`) kept. */
export function preservedLine(r: Runner, k: kept.Kept, job: Job): void {
  const run = `run ${kept.keptId(k)} of ${kept.keptName(k)}: preserved`;
  const s = savedOf(job);
  const tail = "the record is kept and no end is sent";
  if (s === undefined) r.say(`${run}; its agent was stopped; ${tail}`);
  else if ("record" in s) r.say(`${run}; its folder and its resume record stay; ${tail}`);
  else r.say(`${run}; its folder stays, with no resume record (${s.failed}); ${tail}`);
}
