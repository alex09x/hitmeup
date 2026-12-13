/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A kept build Run with no end and no resume record whose agent folder holds a
// handover record this worker cannot read as a whole (another format) is not
// failed as interrupted and its agent is not left alone: only the frozen
// envelope is read. A readable envelope names the agent: its process group is
// stopped only if the pid is still that process (a gone agent, or a pid another
// process got since, is signalled nothing), the Run becomes a preserved Run (the
// resume record of the saved-work layer is written from the folder), and it goes
// on in the same folder with the continue prompt, as a preserved Run does. An
// unreadable envelope signals nothing and deletes nothing: the folder moves
// untouched to the salvage folder as a carry-over of the Ticket and the Run
// ends failed with a text naming it; the next build Run of the Ticket takes it.
// So a format change never needs a drain. A planning Run (shape, lead) whose
// record is of this format but names another Run or folder is not trusted
// either: its folder moves untouched the same way.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUILD_REPORT, BUILD_TREE, ticketOf } from "./carry-over.ts";
import { stopGroup } from "./host-run.ts";
import type { Pass, Runner } from "./runner.ts";
import { agentScopes, NO_START } from "./runner-adopt.ts";
import { carryFailed } from "./runner-carry-failed.ts";
import { doRun } from "./runner-drive.ts";
import {
  type Envelope,
  type Inspected,
  inspect,
  RECORD_FILE,
  readEnvelope,
  readRecord,
} from "./runner-handover.ts";
import { str } from "./runner-place.ts";
import { isPlanKept, planLayout, planSave } from "./runner-plan-layout.ts";
import { folderOfKept, keepAsCarry, startOf } from "./runner-recover.ts";
import { GONE, isBuild } from "./runner-resume.ts";
import { renew, settleGone } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { Watch } from "./runner-watch.ts";
import { readResume, writeResume } from "./saved-work.ts";

/**
 * The process lookup of this module; a test replaces `inspect` to make a lookup
 * fail the way a machine with no /proc and no working ps does.
 */
export const probe: { inspect: (pid: number) => Inspected } = { inspect };

/** Why a converted Run's agent was stopped and its work kept. */
export const CONVERTED =
  "its handover record was of another format: its agent was stopped and its work kept";

/** Why a Run whose handover record has no readable envelope is not continued. */
export const NO_ENVELOPE = "its handover record has no readable envelope";

/** Why a planning Run whose handover record names another Run or folder is not continued. */
export const MISMATCH = "its handover record names another Run or folder";

/**
 * The record file of kept Run `k` with no end and no resume record whose
 * handover record this code cannot read as a whole; for a planning Run also one
 * of this format that adoption did not take, because it names another Run or
 * another folder (`mismatch`: not trusted). Undefined for any other Run.
 */
export function unknownRecord(
  r: Runner,
  k: kept.Kept,
): { file: string; mismatch: boolean } | undefined {
  if (k.end !== null || !(isBuild(k) || isPlanKept(k))) return undefined;
  const folder = folderOfKept(r, k);
  if (readResume(folder).kind !== "missing") return undefined;
  for (const scope of agentScopes(folder, k)) {
    const file = join(scope, "agent", RECORD_FILE);
    if (!existsSync(file)) continue;
    if (readRecord(file) === undefined) return { file, mismatch: false };
    // A record adoption took never comes here: this one is not the Run's own.
    return isPlanKept(k) ? { file, mismatch: true } : undefined;
  }
  return undefined;
}

/**
 * Convert kept Run `k` whose handover record is of another format: what the
 * pass did with it, "kept" when it is left for a later pass (a drain starts
 * nothing), undefined when it is not such a Run.
 */
export async function convertKept(r: Runner, k: kept.Kept): Promise<Pass | "kept" | undefined> {
  const found = unknownRecord(r, k);
  if (found === undefined) return undefined;
  const { file } = found;
  if (r.stop.isSet) return "quit";
  const [id, name] = [kept.keptId(k), kept.keptName(k)];
  if (r.stop.isDraining) {
    r.say(
      `run ${id} of ${name}: handed over in another format; the record is kept for the next worker`,
    );
    return "kept";
  }
  const asked = performance.now();
  // The claim first, with the kept fence. A server that cannot be reached throws:
  // the pass fails, and the record, the agent and the folder stay.
  const renewed = await Promise.race([renew(r, k), r.stop.stopped().then(() => "stop" as const)]);
  if (renewed === "stop") return "quit";
  // A record of this format that is not the Run's own: nothing is signalled, nothing is
  // written into the folder; it moves untouched to the salvage folder.
  if (found.mismatch) {
    if (renewed) return carryFailed(r, k, MISMATCH);
    r.say(`run ${id} of ${name}: gone; nothing is sent`);
    keepAsCarry(r, k, GONE);
    await settleGone(r, k);
    return "ran";
  }
  const read = readEnvelope(file);
  // A record that names another Run is not trusted to name this Run's agent.
  const env = read !== undefined && read.run === id ? read : undefined;
  const seen = env === undefined ? undefined : probe.inspect(env.pid);
  // A lookup that failed says nothing about the agent: it may be alive and writing
  // in the folder. Nothing is signalled, no second agent starts, the folder is not
  // moved and the Run is not forgotten; the next pass looks again.
  if (env !== undefined && seen?.kind === "unknown") {
    r.say(
      `run ${id} of ${name}: process ${env.pid} could not be inspected; the Run is kept and looked at again on the next pass`,
    );
    return "kept";
  }
  if (!renewed) {
    r.say(`run ${id} of ${name}: gone; nothing is sent`);
    if (env !== undefined && seen !== undefined) await stopAgent(r, env, seen);
    keepAsCarry(r, k, GONE);
    await settleGone(r, k);
    return "ran";
  }
  // Nothing is signalled, nothing is deleted: the folder is kept untouched.
  if (env === undefined || seen === undefined) return carryFailed(r, k, NO_ENVELOPE);
  await stopAgent(r, env, seen);
  const folder = folderOfKept(r, k);
  const layout = planLayout(k.handoff);
  const start = startOf(dirname(dirname(file)));
  // A planning Run reads its copy only: its start is read again when its folder notes none.
  if (start === undefined && layout === undefined) return carryFailed(r, k, NO_START);
  try {
    await writeResume(
      folder,
      layout !== undefined
        ? planSave(
            k.handoff,
            layout,
            folder,
            dirname(dirname(file)),
            start ?? null,
            false,
            CONVERTED,
          )
        : {
            run_id: id,
            reason: CONVERTED,
            purpose: str(k.handoff, "run", "purpose") || "build",
            subject: ticketOf(k.handoff),
            start_commit: start ?? null,
            tree: BUILD_TREE,
            report: BUILD_REPORT,
            agent_complete: false,
          },
    );
  } catch (e) {
    return carryFailed(r, k, `its work could not be saved (${(e as Error).message})`);
  }
  r.say(`run ${id} of ${name}: handed over in another format; it continues in its folder`);
  return doRun(r, k, new Watch(asked, r.lease(k.handoff)), true);
}

/**
 * Whether `env.pid` is still the process the record names: it exists and its
 * start identity is the recorded one (a zombie of it included, its group may be
 * left). A gone pid is not: its group id may name an unrelated group now.
 */
function same(env: Envelope, now: Inspected): boolean {
  return now.kind === "found" && now.start === env.start;
}

/** Stop the agent group `env` names, only if its pid is still that process (`now` is its lookup). */
async function stopAgent(r: Runner, env: Envelope, now: Inspected): Promise<void> {
  if (!same(env, now)) {
    r.say(`process ${env.pid} is not the agent the record names: nothing is signalled`);
    return;
  }
  r.say(`its agent group ${env.pgid} is stopped`);
  await stopGroup(env.pgid);
}
