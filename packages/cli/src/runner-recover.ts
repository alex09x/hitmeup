/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a build Run does with the folder of a kept Run that was preserved
// (resume record of the saved-work layer): the folder is checked against the
// record's manifest, and then it continues as the Run's own folder. A folder
// that cannot continue is never discarded: it is moved untouched to the
// salvage folder as a carry-over of the Ticket, and the Run ends failed with a
// text naming that folder. The cases are a folder that no longer matches its
// manifest, and a resume record that is unreadable or of an unknown format.
// The agent folder also notes the commit its checkout started from, so a Run
// whose agent another worker adopts knows it without a resume record.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { purposeOf, subjectOf } from "./carry-kind.ts";
import { agentDone, BUILD_REPORT, BUILD_TREE, previousRun, ticketOf } from "./carry-over.ts";
import { stopGroup } from "./host-run.ts";
import type { Runner } from "./runner.ts";
import { conflict } from "./runner-conflict.ts";
import type { Done } from "./runner-exec.ts";
import type { Git } from "./runner-git.ts";
import { type Envelope, type Handover, ours } from "./runner-handover.ts";
import type { Job } from "./runner-job.ts";
import { runDir, str } from "./runner-place.ts";
import { isPlanKept, planLayout, planSave, scopesOf } from "./runner-plan-layout.ts";
import { checkHandedOver, keepPreserved, keepsWork, Preserved } from "./runner-preserve.ts";
import * as kept from "./runner-state.ts";
import { type Salvaged, salvage, salvageRoot } from "./salvage.ts";
import {
  checkManifest,
  type ResumeRead,
  type ResumeRecord,
  readResume,
  type SaveInput,
  writeResume,
} from "./saved-work.ts";

/** A preserved Run continued in its folder: its record, and whether its agent is past its work. */
export interface Continue {
  record: ResumeRecord;
  skipAgent: boolean;
}

/** The folder of kept Run `k` of Runner `r`. */
export const folderOfKept = (r: Runner, k: kept.Kept): string =>
  runDir(r.state, str(k.handoff, "repo", "name"), kept.keptId(k));

/** Move Run folder `folder` of Run `id` (hand-off `h`) untouched into salvage folder `root` as the carry-over of its subject. */
export function salvageRun(
  root: string,
  h: unknown,
  id: string,
  folder: string,
  start: string | null,
  reason: string,
): Salvaged {
  return salvage(root, folder, {
    run_id: id,
    purpose: purposeOf(h),
    subject: subjectOf(h),
    start_commit: start,
    reason,
    previous_run: previousRun(h),
  });
}

/** Why the folder `run` cannot continue from what `read` found, or undefined when it can. */
export async function unusable(run: string, read: ResumeRead): Promise<string | undefined> {
  if (read.kind === "missing") return "the folder has no resume record";
  if (read.kind === "unreadable") return `its resume record is unreadable (${read.why})`;
  if (read.kind === "unknown-format")
    return `its resume record has an unknown format (${JSON.stringify(read.format)})`;
  if (read.record.tree !== BUILD_TREE) return "its resume record names no checkout of a build Run";
  const differs = await checkManifest(run, read.record);
  return differs === undefined ? undefined : `its folder does not match its manifest (${differs})`;
}

/**
 * The folder `run` of the resumed build Run `job` (starting from `start`),
 * checked against its resume record. Throws the end of the Run when it cannot
 * continue: the folder is then in the salvage folder, untouched, and the text
 * names it.
 */
export async function recoverFolder(job: Job, run: string, start: string): Promise<Continue> {
  const read = readResume(run);
  const why = await unusable(run, read);
  if (why === undefined && read.kind === "readable")
    return { record: read.record, skipAgent: agentDone(run, read.record) };
  const reason = why ?? "its resume record cannot be used";
  if (job.j.salvage === undefined)
    throw new Error(`the Run cannot continue in its folder: ${reason}`);
  const entry = salvageRun(job.j.salvage, job.handoff, job.id, run, start, reason);
  throw new Error(
    `the Run cannot continue in its folder: ${reason}; the folder was moved untouched to the salvage folder ${entry.dir} as a carry-over of the Ticket`,
  );
}

/**
 * Keep the folder of kept Run `k` as a carry-over, with `why`, because the
 * Run goes on no more (its agent cannot be chosen, the server says it is gone);
 * the entry's folder, or undefined when the Run has no folder.
 */
export function keepAsCarry(r: Runner, k: kept.Kept, why: string): string | undefined {
  const folder = folderOfKept(r, k);
  if (!existsSync(folder)) return undefined;
  const read = readResume(folder);
  const start = read.kind === "readable" ? read.record.start_commit : null;
  const entry = salvageRun(
    salvageRoot(r.env.configDir),
    k.handoff,
    kept.keptId(k),
    folder,
    start,
    why,
  );
  r.say(`run ${kept.keptId(k)} of ${kept.keptName(k)}: its folder is kept in ${entry.dir}`);
  return entry.dir;
}

/** Whether kept Run `k` is a build Run (a fix is one too) that may hold a resume record. */
export function isBuild(k: kept.Kept): boolean {
  if (kept.runKind(k) !== "runs") return false;
  const purpose = str(k.handoff, "run", "purpose") || "build";
  return purpose === "build" || purpose === "fix";
}

/**
 * Keep the folder of build Run `k` as a carry-over because its claim is lost
 * after its work was done (the server refused its end): when the folder holds
 * no resume record yet, one is written first (the agent ended its work well
 * when the Run's end is no failure), so the next Run of the Ticket can take
 * the saved checkout. Undefined when the Run has no agent folder to keep.
 */
export async function carryLost(r: Runner, k: kept.Kept, why: string): Promise<string | undefined> {
  if (isPlanKept(k)) return carryLostPlan(r, k, why);
  if (!isBuild(k)) return undefined;
  const folder = folderOfKept(r, k);
  // A Run whose agent folder was taken away at its build's end saved no work.
  if (!existsSync(join(folder, "agent"))) return undefined;
  const start = startOf(join(folder, "agent"));
  if (readResume(folder).kind === "missing" && start !== undefined) {
    try {
      await writeResume(folder, {
        run_id: kept.keptId(k),
        reason: why,
        purpose: str(k.handoff, "run", "purpose") || "build",
        subject: ticketOf(k.handoff),
        start_commit: start,
        tree: BUILD_TREE,
        report: BUILD_REPORT,
        agent_complete: k.end !== null && typeof k.end.failed !== "string",
      });
    } catch (e) {
      r.say(`run ${kept.keptId(k)}: no resume record written (${(e as Error).message})`);
    }
  }
  return keepAsCarry(r, k, why);
}

/**
 * Keep the folder of planning Run `k` (shape, lead) as a carry-over because
 * its claim is lost: a resume record of what it wrote is written first when
 * there is none. Undefined when the Run has no scope folder left to keep.
 */
async function carryLostPlan(r: Runner, k: kept.Kept, why: string): Promise<string | undefined> {
  const layout = planLayout(k.handoff);
  const folder = folderOfKept(r, k);
  const scope = layout === undefined ? undefined : scopesOf(folder, layout).at(-1);
  // A Run whose scope went at its end saved no work.
  if (layout === undefined || scope === undefined) return undefined;
  const complete = k.end !== null && typeof k.end.failed !== "string";
  try {
    await refreshResume(
      folder,
      planSave(k.handoff, layout, folder, scope, startOf(scope) ?? null, complete, why),
    );
  } catch (e) {
    r.say(`run ${kept.keptId(k)}: no resume record written (${(e as Error).message})`);
  }
  return keepAsCarry(r, k, why);
}

/**
 * Write the resume record of `input` for Run folder `folder` as it is now, before
 * it is kept as a carry-over: when there is none, or when a readable one an earlier
 * preserve wrote is there (the agent that was started again in the folder went on
 * after it: its manifest and its completion flag are of the folder as it was then,
 * and would not match it). The earlier record's start commit and completion stay
 * when `input` has none. A record that cannot be read is left as it is.
 */
export async function refreshResume(folder: string, input: SaveInput): Promise<void> {
  const read = readResume(folder);
  if (read.kind === "missing") {
    await writeResume(folder, input);
  } else if (read.kind === "readable") {
    await writeResume(folder, {
      ...input,
      start_commit: input.start_commit ?? read.record.start_commit,
      agent_complete: input.agent_complete === true || read.record.agent_complete === true,
    });
  }
}

/** The file of a build Run's agent folder that names the commit its checkout started from. */
export const START_FILE = "start-commit";

/** Note in agent folder `dir` that its checkout started from `commit`. */
export function noteStart(dir: string, commit: string): void {
  writeFileSync(join(dir, START_FILE), `${commit}\n`);
}

/**
 * The commit the checkout of agent folder `dir` started from, as noted there;
 * undefined when it is not noted (a folder of an older worker). It is never
 * guessed from the checkout's history: its first commit may be older than the
 * start, and the work taken on it would bring back what main deleted since.
 */
export function startOf(dir: string): string | undefined {
  try {
    const noted = readFileSync(join(dir, START_FILE), "utf8").trim();
    // A commit, or the digest a coordinator job's (questionOf) or a plan or question
    // review's (reviewedOf) folder notes.
    return /^([0-9a-f]{40}([0-9a-f]{24})?|(question|review):[0-9a-f]{64})$/.test(noted)
      ? noted
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The commit the files of a Run that went on in its own folder are taken on: `from`,
 * the commit its checkout started from, when store `m` has it, else `start`. The base
 * may have moved while the agent worked: taken on the new base, the files the agent
 * never saw would count as its deletions and reverts. The merge with the base as it is
 * now brings the new base in.
 */
export async function takenOn(
  git: Git,
  m: string,
  from: string | undefined,
  start: string,
): Promise<string> {
  if (from === undefined || from === start) return start;
  try {
    return (await git.isCommit(m, from)) ? from : start;
  } catch {
    return start;
  }
}

/**
 * Why the saved folder of a fix cannot be its folder: its candidate `start` no
 * longer merges with `base` (in store `m`), so its folder is git's conflicted
 * merge; undefined when it merges. `probe` is a scratch file.
 */
export async function fixConflicts(
  git: Git,
  m: string,
  base: string,
  start: string,
  probe: string,
): Promise<string | undefined> {
  mkdirSync(dirname(probe), { recursive: true });
  try {
    const found = await conflict(git, m, base, start, probe);
    return found === undefined
      ? undefined
      : "the fix conflicts with the base as it is now: its folder is the conflicted merge";
  } finally {
    rmSync(probe, { force: true });
  }
}

/** Stop the agent handover record `rec` names, with its group, only if its pid is still that process. */
export async function stopAdopted(rec: Envelope): Promise<void> {
  if (ours(rec)) await stopGroup(rec.pgid);
}

/**
 * Wait first for the agent `rec` names of handed-over build Run `job` (folder
 * `run`), with the folder as it is: no Git step that can fail the Run, and
 * nothing written into its folder, comes before the agent ends. A preserve
 * during the wait keeps the folder with its resume record, and nothing more is
 * done.
 */
export async function adoptFirst(job: Job, rec: Handover, run: string): Promise<Done> {
  const ran = await job.adopt(rec);
  // Handed over again: the agent runs on, and the next worker adopts it in turn.
  checkHandedOver(job, ran);
  if (job.preserving && keepsWork(job)) {
    const start = startOf(join(run, "agent"));
    await keepPreserved(job, run, {
      complete: ran.ok(),
      ...(start !== undefined ? { start } : {}),
    });
    throw new Preserved();
  }
  return ran;
}
