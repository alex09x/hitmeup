/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a Runner keeps its claim and settles a Run (crates/hmu/src/runner_settle.rs
// and runner_refusal.rs): the renewal, the push of a result to the Run's own
// ref, and the end sent to the server. Nothing is written to the remote
// unless the server just said that the Run is still this Runner's, and only
// within the time that answer holds for. A ref that is not there is made;
// one at the saved commit is left; one at another commit is never
// overwritten: the Run then ends as failed, saying so.

import { ClientError, segment } from "@hitmeup/client";
import { agentApi } from "./agent.ts";
import { finishHeld, releaseHeld } from "./carry-over.ts";
import { Failure, fail } from "./failure.ts";
import { signedIn } from "./host-lease.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { type EndOfRun, loadRouting } from "./route-config.ts";
import type { Runner } from "./runner.ts";
import { checkCandidate } from "./runner-build.ts";
import type { EndCommandOptions } from "./runner-end-command.ts";
import { forCandidate, transport } from "./runner-git-author.ts";
import { infrastructureReason } from "./runner-infrastructure.ts";
import { clean } from "./runner-place.ts";
import { carryLost, folderOfKept } from "./runner-recover.ts";
import { maskEndText } from "./runner-report.ts";
import {
  attemptSalvage,
  clearSavedSalvage,
  pendingSalvage,
  sendSalvageNotices,
} from "./runner-salvage.ts";
import * as kept from "./runner-state.ts";
import { useStore } from "./runner-store.ts";
import { Watch } from "./runner-watch.ts";
import { salvageRoots } from "./salvage-location.ts";
import { noteWork } from "./worker-lanes.ts";

type End = Record<string, unknown>;

/** Whether the server says the Run is gone (ended, or taken away). */
export const runGone = (e: unknown) =>
  e instanceof ClientError && e.server?.code === "work.run_gone";

const kind = kept.runKind;

/** Renew the claim of `k`: whether the Run is still this Runner's; throws when the server gave no word. */
export async function renew(r: Runner, k: kept.Kept): Promise<boolean> {
  await signedIn(r.env, r.own);
  try {
    await r.own.client.call("POST", `${r.project}/${kind(k)}/${segment(kept.keptId(k))}/renew`, {
      body: { fence: kept.keptFence(k) },
    });
    return true;
  } catch (e) {
    if (runGone(e)) return false;
    throw agentApi(e);
  }
}

const str = (v: unknown, ...path: string[]) => {
  const x = path.reduce<unknown>((o, key) => at(o, key), v);
  return typeof x === "string" ? x : "";
};

/** A promise that resolves at `deadline` (performance.now ms). */
const until = (deadline: number) => Bun.sleep(Math.max(deadline - performance.now(), 0));

/** Put the result of `k` on its ref, if the Run is this Runner's now: the end to send; undefined: stopped. */
async function publish(r: Runner, k: kept.Kept, end: End, head: string): Promise<End | undefined> {
  const h = k.handoff;
  const asked = performance.now();
  const renewed = await Promise.race([renew(r, k), r.stop.stopped().then(() => "stop" as const)]);
  if (renewed === "stop") return undefined;
  // The end may already be committed: ask for its exact receipt.
  if (!renewed) return end;
  const watch = new Watch(asked, r.lease(h));
  const [ref, name] = [str(h, "run", "ref"), str(h, "repo", "name")];
  const failure = (why: string): End => {
    const machine = infrastructureReason(why);
    return {
      key: k.end_key,
      fence: kept.keptFence(k),
      ...(machine === undefined ? { failed: why } : { infrastructure: machine }),
    };
  };
  let git: ReturnType<typeof forCandidate>;
  try {
    // A repository without an author: the identity the build committed with, kept in its end.
    git = forCandidate(r.cfg.git_env, at(h, "author") ?? at(at(end, "result"), "author"));
  } catch (e) {
    return failure((e as Error).message);
  }
  // The candidate's ref is made in the project's own store, never on its remote. A Run kept from
  // before has its commit in a mirror an earlier Runner kept: it is taken into the store first.
  const unconfirmed = (e: string) =>
    fail("client.transport", `The push is unconfirmed. The result is kept: ${e}`);
  let m: string;
  try {
    m = await useStore(git, r.cfg, r.state, name);
  } catch (e) {
    // A folder that is not there (a disk not mounted) is not a verdict on the result.
    throw unconfirmed((e as Error).message);
  }
  try {
    await checkCandidate(git, m, str(end, "result", "base_sha"), head);
  } catch (e) {
    return failure((e as Error).message);
  }
  const remote = async () => {
    try {
      return await git.remote(m, m, ref);
    } catch (e) {
      throw unconfirmed((e as Error).message);
    }
  };
  type State = { at: string } | { refused: string } | { sent: true };
  const push = async (): Promise<State> => {
    const there = await remote();
    if (there !== undefined) return { at: there };
    if (k.push_refusals >= 3) return { refused: k.last_push_refusal ?? "" };
    const e = await git.push(m, m, head, ref);
    if (e === undefined) return { sent: true };
    if (e.refused) {
      k.push_refusals = Math.min(k.push_refusals + 1, 255);
      k.last_push_refusal = e.why;
      kept.keep(r.state, k);
    }
    const now = await remote();
    if (now !== undefined) return { at: now };
    if (e.refused) return { refused: e.why };
    throw unconfirmed(e.why);
  };
  const outcome = await Promise.race([
    push(),
    r.stop.stopped().then(() => "stop" as const),
    until(watch.deadline).then(() => "late" as const),
  ]);
  if (outcome === "stop") return undefined;
  if (outcome === "late")
    throw fail(
      "client.transport",
      "The push did not answer before the lease deadline. The result is kept.",
    );
  if ("at" in outcome && outcome.at !== head) {
    return {
      failed: `its result could not be stored: the ref of this Run is at another commit in the project's repository (${outcome.at}); it was not overwritten`,
      report: end.report ?? null,
    };
  }
  if ("refused" in outcome) {
    const n = k.push_refusals;
    if (n < 3)
      throw fail(
        "client.transport",
        `The project's repository refused the result's ref (${n} of 3). The result is kept: ${outcome.refused}`,
      );
    return {
      failed: `the project's repository refused the result's ref three times: ${outcome.refused}`,
      report: end.report ?? null,
    };
  }
  return end;
}

/** The console line of the end of Run `id` of `name`, now that the server put its `item` in `state`. */
export function endedLine(
  id: string,
  name: string,
  end: End,
  said: string | undefined,
  item: string,
  state: string,
) {
  let how = "ended";
  if (typeof end.failed === "string") how = `failed (${said ?? end.failed})`;
  else if (typeof end.infrastructure === "string") how = `interrupted (${end.infrastructure})`;
  else if (end.unchanged !== undefined)
    how = "ended with the code unchanged, the same candidate is sent back";
  else if (end.already_done !== undefined)
    how = "ended already done: nothing changed, the evidence goes to review";
  return `run ${id} of ${name}: ${how}; the ${item} is in ${state}`;
}

/** The server's word on a Shape Run's end; a repeat of the failure sent is said as `said`. */
export function whyLine(why: string, end: End, said: string | undefined): string {
  const same =
    said !== undefined && typeof end.failed === "string" && why.trim() === end.failed.trim();
  return line(same ? said : why, 300);
}

/** A full state volume can prevent saving the interruption locally. Still try to deliver it. */
export function keepEnd(r: Runner, k: kept.Kept): void {
  if (k.end !== null) k.end = maskEndText(k.end);
  try {
    kept.keep(r.state, k);
  } catch (e) {
    if (typeof k.end?.infrastructure !== "string" || infrastructureReason(e) === undefined) throw e;
    r.say(
      `run ${kept.keptId(k)}: the state volume cannot save its interruption; sending it directly`,
    );
  }
}

/** A salvage in progress takes precedence over resuming the Run. */
export async function settleQueuedSalvage(r: Runner, k: kept.Kept): Promise<boolean> {
  if (
    !k.gone &&
    k.salvage_folder === undefined &&
    pendingSalvage(r.env.configDir, folderOfKept(r, k)) === undefined
  )
    return false;
  await settle(r, k);
  return true;
}

/** Send the end of `k` (a Run with none had its Runner die under it), its result pushed first; then forget it. */
export async function settle(
  r: Runner,
  k: kept.Kept,
  given?: string,
  discard = false,
): Promise<true | undefined> {
  if (r.stop.isSet) return;
  if (k.withdraw && !discard) {
    try {
      await r.own.client.call("POST", `${r.project}/runs/${segment(kept.keptId(k))}/withdraw`, {
        body: { fence: kept.keptFence(k) },
      });
    } catch (e) {
      if (!runGone(e)) throw agentApi(e);
    }
    kept.forget(r.state, kept.keptId(k));
    noteWork(undefined);
    return;
  }
  const name = kept.keptName(k);
  if (k.gone === true) {
    // The server already said the Run is gone: no result push, no end; only the folder is left.
    if (!discard && !(await keepGone(r, k))) return;
    r.endsAfter("ended");
    if (discard) forgetDiscarded(r, k);
    else await forget(r, k);
    return true;
  }
  if (!discard && !(await keepFolder(r, k))) return;
  let said = given;
  const shape = kept.isRequestRun(k);
  let end: End = k.end ?? { failed: "the Runner stopped during the Run" };
  r.endsAfter("kept");
  const head = str(end, "result", "head_sha");
  if (head !== "") {
    const published = await publish(r, k, end, head);
    if (published === undefined) return;
    // Another reason now: the console says it as it is.
    if (JSON.stringify(published) !== JSON.stringify(end)) said = undefined;
    end = published;
  }
  end = maskEndText(end);
  r.endsAfter("pushed");
  if (JSON.stringify(k.end) !== JSON.stringify(end)) {
    k.end = end;
    keepEnd(r, k);
  }
  const body = { ...end, fence: kept.keptFence(k), key: k.end_key };
  const path = `${r.project}/${kind(k)}/${segment(kept.keptId(k))}/end`;
  const answer = await Promise.race([
    r.own.client.call("POST", path, { body }).then(
      (v) => ({ ok: true as const, v }),
      (e: unknown) => ({ ok: false as const, e }),
    ),
    r.stop.stopped().then(() => "stop" as const),
  ]);
  if (answer === "stop") return;
  if (answer.ok) {
    const [item, state] = shape
      ? ["Request", str(answer.v, "request_state") || "?"]
      : // A lead Run's end answers with the Ticket as it is now.
        ["Ticket", str(answer.v, "ticket_state") || str(answer.v, "ticket", "state") || "?"];
    r.say(endedLine(kept.keptId(k), name, end, said, item, state));
    const why = at(answer.v, "why");
    if (shape && typeof why === "string") r.say(whyLine(why, end, said));
  } else if (runGone(answer.e)) {
    r.say(`run ${kept.keptId(k)} of ${name}: gone; its end was not taken`);
    // The answer is saved before the folder is: when keeping the folder fails, the
    // next pass keeps trying the folder only and never sends this end again.
    k.gone = true;
    kept.keep(r.state, k);
    if (!discard && !(await keepGone(r, k))) return;
  } else {
    throw agentApi(answer.e);
  }
  r.endsAfter("ended");
  if (discard) forgetDiscarded(r, k);
  else await forget(r, k);
  return true;
}

/**
 * Keep the folder of Run `k`, which the server said is gone, as a carry-over.
 * False when the work could not be saved: the folder and the record stay.
 */
async function keepGone(r: Runner, k: kept.Kept): Promise<boolean> {
  // Its delivery never comes: the carry-over it took stays used, with a note.
  try {
    releaseHeld(salvageRoots(r.env), k.handoff, kept.keptId(k), "the server said the Run is gone");
  } catch (e) {
    r.say(`run ${kept.keptId(k)}: its carry-over got no note (${(e as Error).message})`);
  }
  if (
    k.salvage_folder === undefined &&
    pendingSalvage(r.env.configDir, folderOfKept(r, k)) === undefined
  )
    await carryLost(r, k, "the server said the Run is gone");
  return keepFolder(r, k);
}

async function keepFolder(r: Runner, k: kept.Kept): Promise<boolean> {
  const folder = k.salvage_folder ?? folderOfKept(r, k);
  const transfer = pendingSalvage(r.env.configDir, folder);
  if (transfer === undefined) return true;
  const outcome = await attemptSalvage(r, folder, k.handoff, kept.keptId(k));
  if ("waiting" in outcome) return false;
  await sendSalvageNotices(r);
  if (!k.gone) {
    const where =
      "saved" in outcome
        ? `the folder was copied to the salvage folder ${outcome.saved}`
        : outcome.failed;
    const failed =
      typeof k.end?.failed === "string"
        ? k.end.failed
        : `the Run cannot continue in its folder: ${transfer.why}`;
    if (!failed.includes(where)) {
      k.end = { ...k.end, failed: `${failed}; ${where}` };
      kept.keep(r.state, k);
    }
  }
  return true;
}

/** Record the server's decision before attempting to save the original folder. */
export async function settleGone(r: Runner, k: kept.Kept): Promise<void> {
  k.gone = true;
  kept.keep(r.state, k);
  if (await keepGone(r, k)) await forget(r, k);
}

/** The end-of-run options of Runner `r`: the setting from the worker file, the Run log as the sink. */
export function endOptions(r: Runner): EndCommandOptions {
  // The end-of-run setting is the machine owner's: the worker file on this
  // machine, read by the worker and by a standalone Runner alike.
  let setting: EndOfRun | undefined;
  try {
    setting = loadRouting(r.env.configDir)?.end_of_run;
  } catch (e) {
    r.say(`end-of-run commands not run: ${(e as Error).message}`);
  }
  return { setting, log: (l) => r.say(l) };
}

/** The quarantined folder is removed by recovery. Finalize only the claim here. */
function forgetDiscarded(r: Runner, k: kept.Kept): void {
  finishHeld(salvageRoots(r.env), k.handoff, kept.keptId(k));
  kept.forget(r.state, kept.keptId(k));
}

/** Drop the folder and the record of `k`. */
export async function forget(r: Runner, k: kept.Kept): Promise<void> {
  // The outcome lines of the end commands belong to this Run's own log, found
  // from the record's Run id: the lane names the Run before anything is said.
  noteWork(kept.keptId(k) || undefined);
  const folder = k.salvage_folder ?? folderOfKept(r, k);
  const transfer = pendingSalvage(r.env.configDir, folder);
  if (transfer !== undefined && transfer.failed === undefined && transfer.saved === undefined)
    return;
  finishHeld(salvageRoots(r.env), k.handoff, kept.keptId(k));
  if (transfer?.failed === undefined)
    await clean(transport(r.cfg.git_env), r.cfg, r.state, k.handoff, endOptions(r));
  try {
    clearSavedSalvage(r, folder);
    kept.forget(r.state, kept.keptId(k));
  } catch (e) {
    r.say(`run ${kept.keptId(k)}: its record was not removed (${(e as Error).message})`);
  }
}

export { Failure };
