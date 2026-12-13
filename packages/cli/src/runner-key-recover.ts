/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { basename, dirname, join, resolve } from "node:path";
import { forgetSecret, keychainOk, maskRegistered, registerSecret } from "@hitmeup/proto";
import { switchOff } from "./agent-budget.ts";
import { scrubKey } from "./agent-key.ts";
import {
  clearKeyCleanup,
  hasKeyCleanups,
  type KeyCleanup,
  keyCleanupEntries,
  saveKeyCleanup,
  syncDir,
} from "./agent-key-cleanup.ts";
import { installedLaneStates, lockAgentHome } from "./agent-key-fence.ts";
import {
  checkCleanupDir,
  isMissing,
  removeCleanupTree,
  unlockCleanupDirs,
} from "./agent-key-path.ts";
import { stopKeyGroup } from "./agent-key-process.ts";
import { launchKey } from "./agent-key-recovery-lookup.ts";
import { redactResultText, resultMatches } from "./agent-key-result.ts";
import { workerStateRoot } from "./agent-key-route.ts";
import { signedIn } from "./host-lease.ts";
import type { Pass, Runner } from "./runner.ts";
import { adoptKept } from "./runner-adopt.ts";
import { resumeHeld } from "./runner-carry.ts";
import { convertKept } from "./runner-convert.ts";
import { answerJob } from "./runner-coordinate-answer.ts";
import { coordinateKept, discardCoordinateJob } from "./runner-coordinate-keep.ts";
import { transport } from "./runner-git-author.ts";
import { cleanQuarantine, runDir, str } from "./runner-place.ts";
import { planLayout } from "./runner-plan-layout.ts";
import { restartKept } from "./runner-restart.ts";
import { resumeKept } from "./runner-resume.ts";
import { sendSalvageNotices } from "./runner-salvage.ts";
import { settle, settleQueuedSalvage } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { deferKeyCleanup } from "./worker-key-retry.ts";
import { inLane, noteWork } from "./worker-lanes.ts";

export const LAUNCH_KEY_UNAVAILABLE = "the API key used to launch the Run could not be recovered";
const HOME_UNCHECKED =
  "the agent's own folder could not be checked because the launch key is unavailable";
const deferred = new WeakMap<Runner, string>();

function pause(r: Runner, reason: string): false {
  const line = maskRegistered(reason);
  if (deferKeyCleanup(line) && deferred.get(r) !== line) r.say(line);
  deferred.set(r, line);
  return false;
}

const component = (name: string) =>
  name !== "" && name !== "." && name !== ".." && basename(name) === name;
const scopeName =
  /^(?:agent|coordinate|lead|plan-lead|plan-review|question-review|review|shape)(?:-[2-9][0-9]*|-[1-9][0-9]+)?$/;

/** Bind recorded names to the lane; the journal never supplies a mutation target on its own. */
function recordProblem(
  config: string,
  state: string,
  rec: KeyCleanup,
  run?: kept.Kept,
): string | undefined {
  const repo = rec.repo ?? "";
  const [scope, agent] = rec.folders;
  if (
    !keychainOk(rec.service) ||
    !component(rec.agent) ||
    rec.repo === undefined ||
    (repo !== "" && !component(repo)) ||
    (run !== undefined && repo !== str(run.handoff, "repo", "name"))
  )
    return "the cleanup record does not match the Run identity";
  if (rec.home !== join(workerStateRoot(config), "agent-home", rec.agent))
    return "the cleanup record does not match the agent home";
  if (rec.folder !== runDir(state, repo, rec.run))
    return "the cleanup record does not match the Run folder for this lane";
  if (
    scope === undefined ||
    dirname(scope) !== rec.folder ||
    !scopeName.test(basename(scope)) ||
    scope !== resolve(scope) ||
    agent !== join(scope, "agent")
  )
    return "the cleanup record does not match the invocation folders";
  if (run !== undefined) {
    const expected = kept.isPlanLead(run)
      ? "plan-lead"
      : (planLayout(run.handoff)?.scope ?? "agent");
    if (basename(scope).replace(/-\d+$/, "") !== expected)
      return "the cleanup record does not match this Run's invocation";
  }
  try {
    for (const path of [rec.folder, scope, agent, rec.home]) checkCleanupDir(path);
  } catch {
    return "the Run or agent home has an unsafe or inaccessible directory";
  }
}

/** Stop verified writers using only local state, before asking the server to sign in. */
export async function stopPendingKeyAgents(config: string, state: string): Promise<void> {
  for (const entry of keyCleanupEntries(state)) {
    if ("damaged" in entry) continue;
    const { record } = entry;
    if (record.process === null || recordProblem(config, state, record) !== undefined) continue;
    try {
      using fence = lockAgentHome(workerStateRoot(config), record.agent);
      if (fence === undefined || !(await stopKeyGroup(record.process))) continue;
      record.process = null;
      saveKeyCleanup(state, record);
    } catch {
      // Recovery will report the outstanding obligation and retry it.
    }
  }
}

/** Worker startup can stop a surviving group even if the machine login will fail. */
export async function stopInstalledKeyAgents(config: string, worktrees: string | undefined) {
  for (const [state, project] of installedLaneStates(config)) {
    if (!hasKeyCleanups(state)) continue;
    try {
      using _lane = kept.lockState(state);
      const root = worktrees === undefined ? {} : { root: join(worktrees, project) };
      await inLane({ lane: 0, ...root }, () => stopPendingKeyAgents(config, state));
    } catch {
      // A busy or unreadable lane is left to its Runner.
    }
  }
}

export const quarantineFiles = { remove: removeCleanupTree };

/** The discard decision survives a restart even if the launch key comes back. */
async function discardRun(r: Runner, record: KeyCleanup, run: kept.Kept | undefined) {
  const wait = (reason: string) => `run ${record.run}: ${reason}`;
  switchOff(r.env.configDir, record.agent, HOME_UNCHECKED, r.env.now());
  const coordinator =
    record.repo === "ask" &&
    run === undefined &&
    record.folders[0] !== undefined &&
    /^coordinate(?:-|$)/.test(basename(record.folders[0]));
  try {
    await cleanQuarantine(
      transport(r.cfg.git_env),
      r.cfg,
      r.state,
      record.run,
      coordinator || record.repo === "" ? undefined : record.repo,
    );
  } catch {
    return wait("the quarantined Run's store hold or index still needs to be removed");
  }
  let removed = false;
  try {
    await unlockLeadTree(record);
    await quarantineFiles.remove(record.folder);
    removed = true;
  } catch {
    // The record keeps deletion discoverable even after settlement.
  }
  if (run !== undefined) {
    run.end = { failed: LAUNCH_KEY_UNAVAILABLE };
    run.last_push_refusal = null;
    kept.keep(r.state, run);
    syncDir(join(r.state, "runs"));
    if (!(await settle(r, run, undefined, true)))
      return wait("the quarantined Run's failure is pending");
  } else if (coordinator && !(await discardCoordinateJob(r, record.run, LAUNCH_KEY_UNAVAILABLE))) {
    return wait("the quarantined Run's failure is pending");
  }
  if (!coordinator) {
    try {
      syncDir(join(r.state, "runs"));
    } catch (e) {
      if (!isMissing(e)) throw e;
      syncDir(r.state);
    }
  }
  if (!removed) return wait("its quarantined folder still needs to be removed");
  clearKeyCleanup(r.state, record.run);
  return true as const;
}

async function unlockLeadTree(record: KeyCleanup): Promise<void> {
  const scope = record.folders[0];
  if (scope !== undefined && /^lead(?:-|$)/.test(basename(scope)))
    await unlockCleanupDirs(join(scope, "tree"));
}

/** Mask free text persisted by the earlier Runner and keep its fencing envelope intact. */
function scrubJournal(r: Runner, run: kept.Kept, key: string): boolean {
  const end = redactResultText(run.end, maskRegistered);
  if (resultMatches(end, (text) => text.includes(key))) return false;
  run.end = end;
  if (run.last_push_refusal !== null) run.last_push_refusal = maskRegistered(run.last_push_refusal);
  kept.keep(r.state, run);
  syncDir(join(r.state, "runs"));
  return true;
}

async function recoverRecord(
  r: Runner,
  record: KeyCleanup,
  run: kept.Kept | undefined,
  secrets: string[],
): Promise<true | string> {
  const wait = (reason: string) => `run ${record.run}: ${reason}`;
  const problem = recordProblem(r.env.configDir, r.state, record, run);
  if (problem !== undefined) return wait(problem);
  if (record.process !== null)
    return wait("waiting to identify and stop the earlier API key agent");
  using fence = lockAgentHome(workerStateRoot(r.env.configDir), record.agent);
  if (fence === undefined) return wait("the API key agent home is busy");
  if (!record.discard) {
    const key = await launchKey(r.env.configDir, record, r.keySecurity);
    if (key === undefined) return wait("the launch key lookup is temporarily unavailable");
    if (key !== null) {
      registerSecret(key);
      secrets.push(key);
      if (
        !(await scrubKey(record.folders, record.home, key, (why) =>
          switchOff(r.env.configDir, record.agent, why, r.env.now()),
        ))
      )
        return wait("API key cleanup is pending");
      if (run !== undefined && !scrubJournal(r, run, key))
        return wait("the interrupted Run journal still needs API key cleanup");
      await unlockLeadTree(record);
      clearKeyCleanup(r.state, record.run);
      return true;
    }
    record.discard = true;
    saveKeyCleanup(r.state, record);
  }
  fence.unchecked();
  return await discardRun(r, record, run);
}

/** Try every independent obligation, then keep ordinary lane work behind the gate. */
async function recoverKeyCleanups(r: Runner, runs: kept.Kept[], secrets: string[]) {
  const discarded = new Set<string>();
  const pending: string[] = [];
  for (const entry of keyCleanupEntries(r.state)) {
    if ("damaged" in entry) {
      pending.push("an API key cleanup record is unreadable or malformed");
      continue;
    }
    const { record } = entry;
    noteWork(record.run);
    try {
      const result = await recoverRecord(
        r,
        record,
        runs.find((k) => kept.keptId(k) === record.run),
        secrets,
      );
      if (result !== true) pending.push(result);
      else if (record.discard) discarded.add(record.run);
    } catch {
      pending.push(`run ${record.run}: API key cleanup could not finish`);
    }
  }
  if (pending.length === 0) return discarded;
  pause(r, pending.join("; "));
}

async function passKept(r: Runner, runs: kept.Kept[], discarded: Set<string>) {
  await sendSalvageNotices(r);
  for (const k of runs) {
    if (discarded.has(kept.keptId(k))) continue;
    noteWork(kept.keptId(k) || undefined);
    if (k.withdraw) {
      await settle(r, k);
      return "idle";
    }
    if (await settleQueuedSalvage(r, k)) continue;
    // A preserved Run goes on in its folder, and a handed-over Run adopts its agent there,
    // each with its own end key and fence.
    // A handover record of another format is read by its envelope only and converted.
    const preserved =
      (await resumeKept(r, k)) ?? (await adoptKept(r, k)) ?? (await convertKept(r, k));
    if (preserved === "kept") continue;
    if (preserved !== undefined) return preserved;
    // A Run interrupted with a carry-over it took is done again, not settled as interrupted.
    const resumed = await resumeHeld(r, k);
    if (resumed === "kept") continue;
    if (resumed !== undefined) return resumed;
    // A Run a drain let go before its agent started begins again, not settled as interrupted.
    const again = await restartKept(r, k);
    if (again === "kept") continue;
    if (again !== undefined) return again;
    await settle(r, k);
  }
  // A coordinator job an earlier worker handed over or preserved goes on the same way.
  if (r.shape) {
    const job = await coordinateKept(r, answerJob);
    if (job !== undefined && job !== "kept") return job;
  }
}

export async function passAfterKeyCleanup(r: Runner, claim: () => Promise<Pass>): Promise<Pass> {
  noteWork(undefined);
  // A preserve or a handover keeps every kept Run as it is: none is settled, nothing is claimed.
  if (r.stop.isPreserving || r.stop.isHandingOver) return "quit";
  try {
    await stopPendingKeyAgents(r.env.configDir, r.state);
  } catch {
    pause(r, "API key cleanup records could not be read");
    return "idle";
  }
  await signedIn(r.env, r.own);
  const secrets: string[] = [];
  try {
    let runs: kept.Kept[];
    let discarded: Awaited<ReturnType<typeof recoverKeyCleanups>>;
    try {
      runs = kept.all(r.state);
      discarded = await recoverKeyCleanups(r, runs, secrets);
    } catch {
      pause(r, "API key cleanup records could not be read");
      return "idle";
    }
    if (discarded === undefined) return "idle";
    deferred.delete(r);
    return (await passKept(r, runs, discarded)) ?? (await claim());
  } finally {
    for (const key of secrets) forgetSecret(key);
  }
}
