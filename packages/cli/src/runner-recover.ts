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

import { existsSync } from "node:fs";
import { agentDone, BUILD_TREE, previousRun, ticketOf } from "./carry-over.ts";
import type { Runner } from "./runner.ts";
import type { Job } from "./runner-job.ts";
import { runDir, str } from "./runner-place.ts";
import * as kept from "./runner-state.ts";
import { type Salvaged, salvage, salvageRoot } from "./salvage.ts";
import { checkManifest, type ResumeRead, type ResumeRecord, readResume } from "./saved-work.ts";

/** A preserved Run continued in its folder: its record, and whether its agent is past its work. */
export interface Continue {
  record: ResumeRecord;
  skipAgent: boolean;
}

/** The folder of kept Run `k` of Runner `r`. */
export const folderOfKept = (r: Runner, k: kept.Kept): string =>
  runDir(r.state, str(k.handoff, "repo", "name"), kept.keptId(k));

/** Move Run folder `folder` of Run `id` (hand-off `h`) untouched into salvage folder `root` as the carry-over of its Ticket. */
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
    purpose: str(h, "run", "purpose") || "build",
    subject: ticketOf(h),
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
