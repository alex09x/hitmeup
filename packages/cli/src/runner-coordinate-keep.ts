/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The claim of a coordinator job, kept on this machine (no Rust counterpart):
// `coordinate-jobs/<message>.json` in the Runner's state holds the claim's
// answer from before the agent starts until the job is over. A job whose
// worker handed it over (its agent detached in the job's folder, named by a
// handover record) or preserved it (a resume record of what it wrote) is found
// by the next pass of the Coordinator: the claim is renewed with its own key
// first, then the job goes on in its folder (runner-coordinate-answer.ts) and
// its end carries the same key. A kept job with nothing to go on from is left
// to its lease, as before. The server's word that the job is no longer this
// claim's stops its agent and sends nothing: the job's folder becomes a
// carry-over of its question, which the next claim of the question takes.

import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ClientError, files } from "@hitmeup/client";
import { agentApi } from "./agent.ts";
import { syncDir } from "./agent-key-cleanup.ts";
import { isMissing } from "./agent-key-path.ts";
import { finishHeld } from "./carry-over.ts";
import { at } from "./json.ts";
import type { Pass, Runner } from "./runner.ts";
import { type Handover, RECORD_FILE, readEnvelope, readRecord } from "./runner-handover.ts";
import { runDir, str } from "./runner-place.ts";
import {
  type PlanLayout,
  planLayout,
  planSave,
  questionOf,
  scopesOf,
} from "./runner-plan-layout.ts";
import { refreshResume, stopAdopted } from "./runner-recover.ts";
import {
  attemptSalvage,
  clearSavedSalvage,
  pendingSalvage,
  queueSalvage,
  sendSalvageNotices,
} from "./runner-salvage.ts";
import { salvageRoots } from "./salvage-location.ts";
import { readResume, writeResume } from "./saved-work.ts";

/** The folder of kept coordinator jobs in a Runner's state. */
const JOBS = "coordinate-jobs";

/** Why a job the server says is gone keeps its folder. */
export const JOB_GONE = "the server said the job is gone";

/** Why a job whose handover record has no readable envelope is not continued. */
const NO_ENVELOPE = "its handover record has no readable envelope";

/** How a kept job goes on: its agent adopted, or its saved work resumed. */
export type Kept = { adopted?: Handover; resumed?: boolean };

/** The question message a coordinator job's claim `h` answers. */
export const messageOf = (h: unknown): string => str(at(h, "job"), "message");

/** The key of the claim `h`: what its renewal and its end send. */
export function keyOf(h: unknown): Record<string, unknown> {
  const job = at(h, "job");
  return {
    link: str(job, "link"),
    ask: str(job, "ask"),
    message: str(job, "message"),
    fence: at(job, "fence"),
  };
}

/**
 * The identity of claim `h`: its question and its fence. The server claims a
 * question again with a higher fence, so a carry-over one claim took is never
 * taken for another claim's own (the question stays the carry-over's subject).
 */
export const claimOf = (h: unknown): string =>
  `${messageOf(h)}@${String(at(at(h, "job"), "fence"))}`;

/**
 * The hand-off of the job of claim `h`, as its Run sees it: its folder is
 * `ask/<message>`, and its claim (claimOf) is what its carry-overs are taken by.
 */
export const jobHandoff = (h: Record<string, unknown>): Record<string, unknown> => ({
  ...h,
  run: { id: messageOf(h), purpose: "coordinate", claim: claimOf(h) },
  repo: { name: "ask" },
});

const layoutOf = () => planLayout(undefined, "coordinate") as PlanLayout;
const fileOf = (message: string) => `${message.toLowerCase()}.json`;

/** Keep the claim `h` until its job is over. */
export function keepJob(state: string, h: Record<string, unknown>): void {
  files.createDir(join(state, JOBS));
  files.save(join(state, JOBS), fileOf(messageOf(h)), JSON.stringify(h));
}

/** The job of question `message` is over: its kept claim goes. */
export function forgetJob(r: Runner, h: Record<string, unknown>): void {
  finishHeld(salvageRoots(r.env), jobHandoff(h), claimOf(h));
  files.remove(join(r.state, JOBS), fileOf(messageOf(h)));
}

/** Every kept claim; one that cannot be read is left where it is and said. */
function keptJobs(r: Runner): Record<string, unknown>[] {
  let names: string[];
  try {
    names = readdirSync(join(r.state, JOBS)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const n of names.sort()) {
    try {
      out.push(files.loadJson(join(r.state, JOBS), n) as Record<string, unknown>);
    } catch (e) {
      r.say(`coordinator job ${n}: its kept claim cannot be read (${(e as Error).message})`);
    }
  }
  return out;
}

/** Whether the server says the job of a claim is no longer this claim's. */
export const jobGone = (e: unknown) =>
  e instanceof ClientError &&
  (e.server?.code === "address.not_found" || e.server?.code === "work.run_gone");

export const postJobEnd = (r: Runner, body: Record<string, unknown>) =>
  r.own.client.call("POST", `${r.project}/ask-jobs/end`, { body });

/** Fail a quarantined coordinator job without opening or carrying over its reply. */
export async function discardCoordinateJob(
  r: Runner,
  id: string,
  reason: string,
): Promise<boolean> {
  const h = files.loadJson(join(r.state, JOBS), fileOf(id));
  if (h !== undefined) {
    if (r.stop.isSet) return false;
    try {
      await postJobEnd(r, { ...keyOf(h), failed: reason });
    } catch (e) {
      if (!jobGone(e)) throw agentApi(e);
    }
    forgetJob(r, h as Record<string, unknown>);
  }
  try {
    syncDir(join(r.state, JOBS));
  } catch (e) {
    if (!isMissing(e)) throw e;
    syncDir(r.state);
  }
  return true;
}

/** Renew the claim `h`: whether the job is still this claim's; throws when the server gave no word. */
export async function renewJob(r: Runner, h: unknown): Promise<boolean> {
  try {
    await r.own.client.call("POST", `${r.project}/ask-jobs/renew`, { body: keyOf(h) });
    return true;
  } catch (e) {
    if (jobGone(e)) return false;
    throw agentApi(e);
  }
}

/**
 * What the folder `folder` of the job of question `message` holds to go on
 * from: a handover record of this format that names this job and its scope
 * (adopted), a resume record, a record of another format (unknown), or one of
 * this format that names another job or folder (mismatch: not trusted).
 */
function foundIn(
  folder: string,
  message: string,
):
  | { adopted: Handover }
  | { resumed: true }
  | { unknown: string }
  | { mismatch: string }
  | undefined {
  if (readResume(folder).kind !== "missing") return { resumed: true };
  // The scope made last is the one the job's agent last worked in.
  const scope = scopesOf(folder, layoutOf()).at(-1);
  const file = scope === undefined ? undefined : join(scope, "agent", RECORD_FILE);
  if (scope === undefined || file === undefined || !existsSync(file)) return undefined;
  const rec = readRecord(file);
  if (rec === undefined) return { unknown: file };
  if (rec.run === message && resolve(rec.cwd) === resolve(join(scope, "tree")))
    return { adopted: rec };
  return { mismatch: file };
}

/**
 * The server said the job of claim `h`, whose Coordinator this worker has just
 * let go for a handover, is gone: the Coordinator is stopped (only if its
 * handover record still names that process), nothing is sent, and the job's
 * folder becomes a carry-over of the question.
 */
export async function goneReleased(r: Runner, h: Record<string, unknown>): Promise<void> {
  const message = messageOf(h);
  const found = foundIn(runDir(r.state, "ask", message), message);
  if (found !== undefined && "adopted" in found) await stopAdopted(found.adopted);
  await carryJob(r, h, JOB_GONE);
}

/** Why a job whose handover record names another job or folder is not continued. */
export const MISMATCH = "its handover record names another Run or folder";

/** How a job's folder is kept as a carry-over. */
export interface CarryHow {
  /** Whether its Coordinator had ended its work well (its reply is whole). */
  complete?: boolean;
  /**
   * Moved as it is, with no resume record written: a folder that cannot be
   * trusted (its handover record has no readable envelope), which the next
   * claim of the question takes only as a carried folder.
   */
  untouched?: boolean;
  endFailed?: boolean;
}

/**
 * Keep the folder of the job of claim `h` as a carry-over of its question, for
 * `why`: a resume record of what it wrote is written first when there is none
 * (unless `how.untouched`). The entry's folder, or undefined when the job has no folder.
 */
export async function carryJob(
  r: Runner,
  h: Record<string, unknown>,
  why: string,
  how: CarryHow = {},
) {
  const message = messageOf(h);
  const folder = runDir(r.state, "ask", message);
  if (!existsSync(folder)) {
    forgetJob(r, h);
    return;
  }
  const layout = layoutOf();
  const scope = scopesOf(folder, layout).at(-1);
  const start = questionOf(h);
  if (scope !== undefined && how.untouched !== true) {
    const input = planSave(jobHandoff(h), layout, folder, scope, start, how.complete === true, why);
    try {
      // A record an earlier preserve wrote is brought up to date: the restarted Coordinator went on after it.
      await refreshResume(folder, input);
    } catch (e) {
      r.say(`coordinator job ${message}: no resume record written (${(e as Error).message})`);
    }
  }
  const read = readResume(folder);
  const from = read.kind === "readable" ? read.record.start_commit : start;
  queueSalvage(r, folder, from, why, how.endFailed);
  await settleJobSalvage(r, h, folder);
}

export async function settleJobSalvage(
  r: Runner,
  h: Record<string, unknown>,
  folder: string,
): Promise<boolean> {
  const transfer = pendingSalvage(r.env.configDir, folder);
  if (transfer === undefined) return false;
  const outcome = await attemptSalvage(r, folder, jobHandoff(h), claimOf(h));
  if ("waiting" in outcome) return true;
  await sendSalvageNotices(r);
  if (transfer.endJob) {
    const where =
      "saved" in outcome ? `copied to the salvage folder ${outcome.saved}` : outcome.failed;
    const failed = `${where}. The job cannot continue in its folder: ${transfer.why}`;
    try {
      await postJobEnd(r, { ...keyOf(h), failed: failed.slice(0, 300) });
    } catch (e) {
      r.say(`coordinator job ${messageOf(h)}: the end was not taken: ${(e as Error).message}`);
    }
  }
  clearSavedSalvage(r, folder);
  forgetJob(r, h);
  return true;
}

/**
 * Go on with a kept coordinator job (handed over or preserved): what the pass
 * did, "kept" when it is left for a later pass (a drain starts nothing),
 * undefined when there is none. `answer` does the job (runner-coordinate-answer.ts).
 */
export async function coordinateKept(
  r: Runner,
  answer: (r: Runner, h: Record<string, unknown>, how: Kept) => Promise<boolean>,
): Promise<Pass | "kept" | undefined> {
  for (const h of keptJobs(r)) {
    const message = messageOf(h);
    const folder = runDir(r.state, "ask", message);
    if (await settleJobSalvage(r, h, folder)) continue;
    const found = foundIn(folder, message);
    // Nothing to go on from: the job is left to its lease, as before.
    if (found === undefined) {
      forgetJob(r, h);
      continue;
    }
    if (r.stop.isSet) return "quit";
    if (r.stop.isDraining) {
      r.say(`coordinator job ${message}: kept for the next worker`);
      return "kept";
    }
    // The claim first, with its own key. A server that cannot be reached throws:
    // the pass fails, and the record, the agent and the folder stay.
    const renewed = await Promise.race([
      renewJob(r, h),
      r.stop.stopped().then(() => "stop" as const),
    ]);
    if (renewed === "stop") return "quit";
    if (!renewed) {
      r.say(`coordinator job ${message}: gone; nothing is sent`);
      if ("adopted" in found) await stopAdopted(found.adopted);
      // An agent no envelope names may still run: its folder is moved as it is.
      let untouched = "mismatch" in found;
      if ("unknown" in found) {
        const env = readEnvelope(found.unknown);
        if (env !== undefined && env.run === message) await stopAdopted(env);
        else untouched = true;
      }
      await carryJob(r, h, JOB_GONE, { untouched });
      return "ran";
    }
    if ("mismatch" in found) {
      await failJob(r, h, MISMATCH);
      return "ran";
    }
    if ("unknown" in found) {
      const resumed = await convertJob(r, h, found.unknown);
      if (resumed) await answer(r, h, { resumed: true });
      return "ran";
    }
    const how =
      "adopted" in found ? "its agent is adopted in its folder" : "it continues in its folder";
    r.say(`coordinator job ${message}: kept from an earlier worker; ${how}`);
    await answer(r, h, found);
    return "ran";
  }
  return undefined;
}

/**
 * A kept job whose handover record is of another format: its agent is stopped
 * only if the envelope still names that process, and its work becomes a
 * preserved job's (true). An unreadable envelope signals nothing and deletes
 * nothing: the folder becomes a carry-over of the question and the job ends
 * failed with a text naming it (false).
 */
async function convertJob(r: Runner, h: Record<string, unknown>, file: string): Promise<boolean> {
  const message = messageOf(h);
  const env = readEnvelope(file);
  const folder = runDir(r.state, "ask", message);
  if (env !== undefined && env.run === message) {
    await stopAdopted(env);
    const scope = dirname(dirname(file));
    const why =
      "its handover record was of another format: its agent was stopped and its work kept";
    try {
      const input = planSave(jobHandoff(h), layoutOf(), folder, scope, questionOf(h), false, why);
      await writeResume(folder, input);
      return true;
    } catch (e) {
      r.say(`coordinator job ${message}: its work could not be saved (${(e as Error).message})`);
    }
  }
  await failJob(r, h, NO_ENVELOPE);
  return false;
}

/**
 * A kept job that cannot continue in its folder for `why`: the folder moves
 * untouched to the salvage folder as a carry-over of the question (nothing is
 * signalled, nothing is written into it: the next claim takes it only as a
 * carried folder), and the job ends failed with a text naming it.
 */
async function failJob(r: Runner, h: Record<string, unknown>, why: string): Promise<void> {
  await carryJob(r, h, why, { untouched: true, endFailed: true });
}
