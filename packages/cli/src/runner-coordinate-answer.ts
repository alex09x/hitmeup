/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One coordinator job answered (no Rust reference): its claim is renewed while
// it runs, its Coordinator writes the reply in the job's folder (a fresh one,
// the folder an earlier worker handed over or preserved, or a carry-over of
// the question; runner-plan-work.ts), and the reply, or why there is none, is
// its end. A preserve stops the Coordinator cleanly, keeps the folder with its
// resume record and the claim with no end. A claim the server says is no
// longer this one's stops the Coordinator and sends nothing: the folder is
// kept as a carry-over of the question.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ClientError } from "@hitmeup/client";
import { billingOf } from "./agent-cost.ts";
import { at } from "./json.ts";
import { choose, chosenOptions, RefusedError } from "./route.ts";
import { streams } from "./run-activity.ts";
import type { Runner } from "./runner.ts";
import { coordinatePrompt, jobEnd, readReply } from "./runner-coordinate.ts";
import {
  carryJob,
  forgetJob,
  goneReleased,
  JOB_GONE,
  jobGone,
  jobHandoff,
  type Kept,
  keyOf,
  messageOf,
  postJobEnd,
  renewJob,
  settleJobSalvage,
} from "./runner-coordinate-keep.ts";
import { heldBeforeStart, holdOver } from "./runner-hold.ts";
import { Job } from "./runner-job.ts";
import { runLimitMs } from "./runner-limit.ts";
import { discard, indexPath, runDir } from "./runner-place.ts";
import { type PlanLayout, planLayout, questionOf, REPLY } from "./runner-plan-layout.ts";
import { planWork } from "./runner-plan-work.ts";
import {
  endedWork,
  HANDOVER_BUDGET_MS,
  HandedOver,
  PRESERVED,
  Preserved,
  savedOf,
} from "./runner-preserve.ts";
import { missingNote } from "./runner-rules.ts";
import { resolveRulesFor } from "./runner-rules-source.ts";
import { pendingSalvage, queueSalvage } from "./runner-salvage.ts";
import { endOptions } from "./runner-settle.ts";
import { withPrompt } from "./runner-start.ts";
import { salvageRoots } from "./salvage-location.ts";
import { noteDrained } from "./worker-lanes.ts";

/** How often a claim is renewed when the server did not say (ms). */
const RENEW_MS = 3 * 60_000;
/** How many times the end of a job is sent before the reply is left to the lease. */
const END_TRIES = 8;

/** An answer of the server that sending again cannot change (not a timeout, not a server fault). */
const refusedForGood = (e: unknown) => {
  const s = e instanceof ClientError && e.kind === "server" ? (e.server?.status ?? 0) : 0;
  return s >= 400 && s < 500 && s !== 408 && s !== 429;
};

/**
 * End the copies in a coordinator job's folder with the end-of-run command and
 * remove it: its scope, and one an earlier claim of the same message left
 * (its reply was not taken). The job's ledger and list of kept scopes go too,
 * unless a scan error kept the folder.
 */
async function endJob(j: Job, state: string): Promise<void> {
  if (!(await j.drop(j.folder))) return;
  for (const name of ["ended", "kept-scopes"]) discard(indexPath(state, j.id, name));
}

/**
 * Answer the job of claim `h` (`how`: it goes on from an earlier worker's
 * folder). Whether it counts as a Run: false when no Coordinator may run now
 * (the job waits for its lease to run out and is taken again).
 */
export async function answerJob(
  r: Runner,
  h: Record<string, unknown>,
  how: Kept = {},
): Promise<boolean> {
  const message = messageOf(h);
  if (pendingSalvage(r.env.configDir, runDir(r.state, "ask", message)) !== undefined) {
    await settleJobSalvage(r, h, runDir(r.state, "ask", message));
    return false;
  }
  const key = keyOf(h);
  let preserving = false;
  let gone = false;
  let stop: (why: string) => void = () => {};
  // Resolves when a renewal hears that the job is gone (it ends the hold of a kept job).
  let lost: () => void = () => {};
  const goneNow = new Promise<void>((res) => {
    lost = res;
  });
  const cancel = new Promise<string>((res) => {
    stop = res;
  });
  // The claim holds only while it is renewed; renewing runs until the job is over.
  const leaseMs = at(at(h, "job"), "lease_ms");
  const every = Math.max(typeof leaseMs === "number" ? leaseMs / 3 : RENEW_MS, 1000);
  const renew = setInterval(() => {
    renewJob(r, h).then(
      (held) => {
        if (held || gone) return;
        // Its Coordinator is stopped cleanly and what it wrote is kept for the question.
        gone = true;
        preserving = true;
        stop(JOB_GONE);
        lost();
      },
      (e) => r.say(`coordinator job ${message}: renew failed: ${(e as Error).message}`),
    );
  }, every);
  // Whether the server took the end. A reply is kept and sent again until it
  // is taken, or the server says the job is not this claim's any more ("gone").
  const end = async (body: Record<string, unknown>): Promise<boolean | "gone"> => {
    for (let n = 1; ; n++) {
      try {
        await postJobEnd(r, { ...key, ...body });
        return true;
      } catch (e) {
        if (jobGone(e)) return "gone";
        r.say(`coordinator job ${message}: the end was not taken: ${(e as Error).message}`);
        if (refusedForGood(e) || n >= END_TRIES) return false;
        await r.env.sleep(Math.min(n * 1000, 10_000));
      }
    }
  };
  // The claim was lost at its end: the work never delivers, and its folder is kept for the question.
  const lostAtEnd = async (complete: boolean) => {
    r.say(`coordinator job ${message}: gone at its end; its folder is kept for the question`);
    await carryJob(r, h, JOB_GONE, { complete });
  };
  let chosen: Awaited<ReturnType<typeof choose>>;
  try {
    // An adopted Coordinator was chosen and started already: nothing is chosen anew.
    chosen =
      how.adopted !== undefined
        ? { argv: [...how.adopted.argv], acp: false }
        : await choose(r.cfg.command, h, r.env.now());
  } catch (e) {
    clearInterval(renew);
    if (!(e instanceof RefusedError)) throw e;
    // Not failed: the job waits for this lease to run out, and is taken again.
    r.say(`coordinator job ${message}: ${e.refused.said}`);
    // The work an earlier worker kept is not lost with the claim: the next claim takes it.
    if (how.resumed === true) await carryJob(r, h, e.refused.said);
    else forgetJob(r, h);
    return false;
  }
  try {
    const cfg = { ...r.cfg };
    if (chosen.acp && !streams(chosen.argv)) cfg.protocol = "acp";
    const handoff = await resolveRulesFor(cfg, r.env.configDir, jobHandoff(h));
    void r.stop.stopped().then(() => stop("the Runner was stopped during the job"));
    void r.stop.preserved().then(() => {
      preserving = true;
      stop(PRESERVED);
    });
    const job = new Job({
      cfg,
      state: r.state,
      addr: r.addr,
      handoff,
      argv: chosen.argv,
      managed: r.env.var("HMU_WORKER_RECOVER_ONLY") !== undefined,
      cancel,
      // A `--full` drain's wait (a hold) met before its Coordinator started: none starts, and
      // the job is preserved with its claim kept for the next worker (runner-hold.ts).
      preserving: (): boolean =>
        preserving || heldBeforeStart(r, how.adopted !== undefined, job.launched),
      salvage: salvageRoots(r.env),
      saveForRecovery: (folder, start, why) => queueSalvage(r, folder, start, why, true),
      ...(how.resumed === true ? { resumed: true } : {}),
      ...(how.adopted !== undefined ? { adopted: how.adopted } : {}),
      ...chosenOptions(chosen),
      ledger: r.env.configDir,
      ...(how.adopted?.billing ? { billing: how.adopted.billing } : billingOf(chosen)),
      end: endOptions(r),
    });
    // A handover lets a detached Coordinator run on; one in the worker's pipes is preserved.
    void r.stop.handingOver().then(() => {
      if (job.canHandOver(chosen.argv)) return job.release();
      preserving = true;
      stop(PRESERVED);
    });
    const missing = missingNote(handoff);
    if (missing !== undefined) r.say(`coordinator job ${message}: ${missing.trimEnd()}`);
    const layout = planLayout(handoff, "coordinate") as PlanLayout;
    let outcome: { reply: string } | { failed: string } | "preserved" | "handed-over";
    try {
      const reply = await planWork(job, layout, {
        start: async () => questionOf(h),
        prepare: async (scope) => {
          mkdirSync(join(scope, "tree"), { recursive: true });
        },
        agent: async (scope, extra) => {
          const replyFile = join(scope, REPLY);
          const [argv, stdin] = await withPrompt(job, coordinatePrompt(handoff, replyFile, extra));
          return job.agent(argv, join(scope, "tree"), stdin, runLimitMs(r.cfg, handoff), [
            ["HMU_COORDINATE_REPLY", replyFile],
          ]);
        },
        finish: async (scope, ran) => {
          if (ran !== undefined && !ran.ok()) throw new Error(ran.why("the Coordinator"));
          try {
            return readReply(scope);
          } catch (e) {
            throw new Error(
              `The Coordinator did not leave a readable reply: ${(e as Error).message}`,
            );
          }
        },
      });
      outcome = { reply };
    } catch (e) {
      if (e instanceof HandedOver) outcome = "handed-over";
      else outcome = e instanceof Preserved ? "preserved" : { failed: (e as Error).message };
    }
    if (job.cleanupPending) {
      r.say(`coordinator job ${message}: API key cleanup is pending`);
      return true;
    }
    // A preserve that comes after the job ended its work changes nothing: its end is delivered.
    if (preserving && !endedWork(job) && !gone && outcome !== "handed-over") outcome = "preserved";
    if (gone && outcome !== "handed-over") {
      r.say(`coordinator job ${message}: gone; nothing is sent`);
      await carryJob(r, h, JOB_GONE, {
        complete: typeof outcome === "object" && "reply" in outcome,
      });
      return true;
    }
    if (outcome === "handed-over") {
      // Renewed just before this worker lets it go: the next one has a whole lease to adopt it.
      // Only the server's word that the job is gone stops the Coordinator; no answer keeps the handover.
      // Once let go, its Coordinator no longer stops with the wait: a gone answer of any
      // renewal (a periodic one too, before or during this one) stops it here.
      // Bounded by the handover's budget: a request with no answer keeps the handover record.
      const held = gone
        ? false
        : await Promise.race([
            renewJob(r, h).catch(() => undefined),
            Bun.sleep(HANDOVER_BUDGET_MS).then(() => undefined),
          ]);
      if (held === false || gone) {
        r.say(`coordinator job ${message}: gone as it was handed over; nothing is sent`);
        await goneReleased(r, h);
        noteDrained("stopped", `coordinator job ${message}`);
        return true;
      }
      noteDrained("handed over", `coordinator job ${message}`);
      r.say(
        `coordinator job ${message}: handed over; its Coordinator runs on in its folder and the claim is kept for the next worker${held === undefined ? " (the last renewal got no answer; the next worker renews it first)" : ""}`,
      );
      return true;
    }
    if (outcome === "preserved") {
      const s = savedOf(job);
      const kept =
        s !== undefined && "record" in s
          ? "its folder and its resume record stay"
          : `its folder stays${s !== undefined && "failed" in s ? `, with no resume record (${s.failed})` : ""}`;
      r.say(`coordinator job ${message}: preserved; ${kept}; the claim is kept and no end is sent`);
      noteDrained("preserved", `coordinator job ${message}`);
      // Kept by a `--full` drain's wait (runner-hold.ts): the renewal above goes on until the
      // worker drains, so the claim is still this one's when the next worker takes the job.
      if (r.stop.isHeld) {
        await Promise.race([holdOver(r), goneNow]);
        if (gone) r.say(`coordinator job ${message}: gone while it was kept; nothing is sent`);
      }
      return true;
    }
    if ("failed" in outcome) {
      r.say(`coordinator job ${message}: ${outcome.failed}`);
      if (await settleJobSalvage(r, h, job.folder)) return true;
      // A failed job's copy is ended and removed at once; nothing in it is sent again.
      if ((await end(jobEnd(handoff, outcome))) === "gone") await lostAtEnd(false);
      else {
        await endJob(job, r.state);
        forgetJob(r, h);
      }
      return true;
    }
    r.say(`coordinator job ${message}: replied`);
    // Kept until the server takes it: the reply file goes only after that. The
    // end carries each missing knowledge-base entry of the rules and why, whole.
    const taken = await end(jobEnd(handoff, outcome));
    if (taken === "gone") await lostAtEnd(true);
    else {
      if (taken) await endJob(job, r.state);
      forgetJob(r, h);
    }
    return true;
  } finally {
    clearInterval(renew);
    chosen.release?.();
  }
}
