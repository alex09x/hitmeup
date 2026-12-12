/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Run of a claim (crates/hmu/src/runner/drive.rs): the agent chosen, the
// build while the claim is renewed, the activity reported apart from it, the
// end kept and settled.

import type { Client } from "@hitmeup/client";
import { noStronger, type usage } from "@hitmeup/proto";
import { billingOf } from "./agent-cost.ts";
import { signedIn } from "./host-lease.ts";
import { at } from "./json.ts";
import { choose, RefusedError, startedWith } from "./route.ts";
import { streams } from "./run-activity.ts";
import type { Pass, Runner } from "./runner.ts";
import { build, handoffDenied } from "./runner-build.ts";
import { GONE, releaseGone } from "./runner-carry.ts";
import { withGitCancel } from "./runner-git-cancel.ts";
import type { Handover } from "./runner-handover.ts";
import { heldBeforeStart, holdLease, keepHeld } from "./runner-hold.ts";
import { Job } from "./runner-job.ts";
import { catalogRouter } from "./runner-lead-route.ts";
import { isPlanKept } from "./runner-plan-layout.ts";
import {
  endedWork,
  HANDOVER_BUDGET_MS,
  handedOverJob,
  PRESERVED,
  preservedLine,
  savedOf,
} from "./runner-preserve.ts";
import { carryLost, keepAsCarry, stopAdopted } from "./runner-recover.ts";
import { goneAfterRelease, renewReleased } from "./runner-release-gone.ts";
import { repeatOff } from "./runner-repeat.ts";
import { missingNote } from "./runner-rules.ts";
import { resolveRulesFor } from "./runner-rules-source.ts";
import { endOptions, forget, renew, settle } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import type { Watch } from "./runner-watch.ts";
import { salvageRoot } from "./salvage.ts";
import { noteDrained } from "./worker-lanes.ts";

/** Report the agent's activity in order, apart from the Run; the first report is the route. */
function poster(r: Runner, k: kept.Kept, route: unknown) {
  const path = `${r.project}/${kept.runKind(k)}/${kept.keptId(k)}/activity`;
  const fence = at(k.handoff.run, "fence");
  // A lead Run and a plan lead round have no activity list on the server:
  // nothing is sent for them.
  const silent = kept.isLead(k) || kept.isPlanLead(k);
  const queue: Record<string, unknown>[] = route === undefined || silent ? [] : [{ fence, route }];
  let refused: string | undefined;
  let wake = () => {};
  let closed = false;
  const task = (async () => {
    for (;;) {
      const body = queue.shift();
      if (body === undefined) {
        if (closed) return refused;
        await new Promise<void>((r) => {
          wake = r;
        });
        continue;
      }
      // The session may expire between two claim renewals (every third of a
      // lease, while it is renewed only 2 minutes before its end): renew it
      // when due, so a batch is not refused for an old token and lost.
      await signedIn(r.env, r.own).catch(() => {});
      const c: Client = r.own.client;
      const sent = await Promise.race([
        c.call("POST", path, { body }).then(
          () => "ok",
          (e: Error) => e.message,
        ),
        Bun.sleep(5000).then(() => "no answer in 5 s"),
      ]);
      if (sent !== "ok") refused ??= sent;
    }
  })();
  return {
    send: (source: unknown, entries: unknown[]) => {
      if (silent) return;
      queue.push(source !== undefined ? { fence, source, entries } : { fence, entries });
      wake();
    },
    /** The usage an ACP session reports (the Run's total so far). */
    usage: (u: usage.Usage) => {
      if (silent) return;
      queue.push({ fence, usage: u });
      wake();
    },
    close: () => {
      closed = true;
      wake();
      return task;
    },
  };
}

/**
 * Do kept Run `k`; `resumed`: it was preserved, and goes on in its own folder;
 * `adopted`: it was handed over, and the agent this record names is waited for
 * in its own folder. An adopted agent is never stopped for a renewal the
 * server gave no answer to: the renewal is tried again at the next tick, and
 * there is no local deadline.
 */
export async function doRun(
  r: Runner,
  k: kept.Kept,
  watch: Watch,
  resumed = false,
  adopted?: Handover,
): Promise<Pass> {
  const name = kept.keptName(k);
  const id = kept.keptId(k);
  // A preserve or a handover asked before the Run began: its record stays, with no end, and
  // nothing starts (a drain starts no agent).
  if (r.stop.isPreserving || r.stop.isHandingOver) {
    // A fresh Run is marked to begin again: the next worker renews it and starts it anew,
    // with the same end key and fence (runner-restart.ts). A preserved or handed-over Run
    // keeps its own record.
    if (!resumed && adopted === undefined) kept.markRestart(r.state, k);
    r.say(`run ${id} of ${name}: preserved before it began; the record is kept`);
    noteDrained("preserved", id);
    return "quit";
  }
  // A `--full` drain's wait (a hold) met before the Run began, as the answer of a claim sent
  // just before it: no long agent starts, and the Run is kept for the next worker.
  if (heldBeforeStart(r, adopted !== undefined, false)) return keepHeld(r, k, watch, !resumed);
  const denied = handoffDenied(r.cfg, k.handoff);
  if (denied !== undefined) {
    r.say(`run ${id} of ${name}: ${denied}`);
    // An agent that may not run here is not left running in a folder that is moved.
    if (adopted !== undefined) await stopAdopted(adopted);
    // The work a preserved or handed-over Run saved is not discarded with its end.
    if (resumed || adopted !== undefined) keepAsCarry(r, k, denied);
    k.end = { failed: denied };
    kept.keep(r.state, k);
    await settle(r, k);
    return "ran";
  }
  let chosen: Awaited<ReturnType<typeof choose>>;
  try {
    // A lead Run outside a worker chooses its model among the machine's catalog too.
    const lead = kept.isLead(k) ? catalogRouter(r.env) : undefined;
    // An adopted agent was chosen and started already: it is the command, and nothing is chosen anew.
    chosen =
      adopted !== undefined
        ? { argv: [...adopted.argv], acp: false }
        : await choose(r.cfg.command, k.handoff, r.env.now(), lead);
  } catch (e) {
    if (!(e instanceof RefusedError)) throw e;
    r.say(`run ${id} of ${name}: ${e.refused.said}`);
    if (resumed) keepAsCarry(r, k, e.refused.said);
    // No stronger agent: the Ticket does not wait for one, a person decides.
    k.end = {
      failed: e.refused.stronger
        ? noStronger(e.refused.kept)
        : `Waiting for an agent: ${e.refused.kept}`,
    };
    kept.keep(r.state, k);
    await settle(r, k, e.refused.said);
    // Not at once again: the Ticket waits and the poll paces it.
    return "idle";
  }
  let offHold = () => {};
  try {
    const rt = chosen.route;
    r.say(`run ${id} of ${name}: ${rt !== undefined ? startedWith(rt) : "started"}`);
    const cfg = { ...r.cfg };
    if (chosen.acp && !streams(chosen.argv)) cfg.protocol = "acp";
    const post = poster(r, k, chosen.route);
    let cancel: (why: string) => void = () => {};
    const ended = new Promise<string>((res) => {
      cancel = res;
    });
    // Set before the cancel: the agent is then stopped cleanly and the Run's work kept.
    let preserving = false;
    const managed = r.env.var("HMU_WORKER_RECOVER_ONLY") !== undefined;
    const handoff = await resolveRulesFor(cfg, r.env.configDir, k.handoff);
    const missing = missingNote(handoff);
    if (missing !== undefined) r.say(`run ${id} of ${name}: ${missing.trimEnd()}`);
    const job = new Job({
      cfg,
      state: r.state,
      addr: r.addr,
      handoff,
      argv: chosen.argv,
      limits: r.env.configDir,
      managed,
      activity: post.send,
      usage: post.usage,
      ...(chosen.want ? { want: chosen.want } : {}),
      ...(chosen.limit ? { limit: chosen.limit } : {}),
      cancel: ended,
      // A hold that comes while the Run makes its checkout or its prompt: its agent does not start.
      preserving: (): boolean =>
        preserving || heldBeforeStart(r, adopted !== undefined, job.launched),
      ...(chosen.still ? { still: chosen.still } : {}),
      ...(chosen.after ? { after: chosen.after } : {}),
      ...(chosen.agent !== undefined ? { catalog: true } : {}),
      ...(chosen.off ? { off: chosen.off } : {}),
      // An adopted agent is billed by what its record names; a fresh one by the choice.
      ...(adopted?.billing ? { billing: adopted.billing } : billingOf(chosen)),
      // The scopes the Run discards while it runs end the way its folder does at its end.
      end: endOptions(r),
      salvage: salvageRoot(r.env.configDir),
      ...(resumed ? { resumed: true } : {}),
      ...(adopted !== undefined ? { adopted } : {}),
    });
    // The Run's preparation (checkout, fetch) is Git commands that may hold for minutes: a
    // drain, a stop or a lost claim before its agent starts ends them, never waits for them.
    let abandon: (why: string) => void = () => {};
    const abandoned = new Promise<string>((res) => {
      abandon = res;
    });
    const built = withGitCancel(abandoned, () => build(job)).then((r) => ({
      kind: "built" as const,
      r,
    }));
    // A hold (`--full` wait) before the agent launched ends the preparation too (runner-hold.ts).
    offHold = r.stop.onHold(() => {
      if (heldBeforeStart(r, adopted !== undefined, job.launched)) abandon("the worker holds");
    });
    type Out =
      | { kind: "built"; r: Awaited<ReturnType<typeof build>> }
      | { kind: "quit" | "gone" | "unconfirmed" | "preserve" }
      | { kind: "handover" };
    // A handover is for a Run of every purpose (build, shape, lead, Ticket review, plan
    // review, question review): its agent runs detached and is let go.
    const handover = r.stop.handingOver().then(() => "handover" as const);
    // The local deadline: none for an adopted agent, which a server that gives no answer never stops.
    const late = <T>(v: T): Promise<T> =>
      adopted !== undefined
        ? new Promise<T>(() => {})
        : Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => v);
    let unanswered = false;
    let out: Out | undefined;
    while (out === undefined) {
      const step = await Promise.race([
        built,
        r.stop.stopped().then(() => ({ kind: "quit" as const })),
        r.stop.preserved().then(() => ({ kind: "preserve" as const })),
        handover.then((kind) => ({ kind })),
        late({ kind: "unconfirmed" as const }),
        r.env.sleep(watch.every).then(() => ({ kind: "tick" as const })),
      ]);
      if (step.kind !== "tick") {
        out = step;
        break;
      }
      const asked = performance.now();
      const renewed = await Promise.race([
        renew(r, k).then(
          (v) => (v ? ("yes" as const) : ("no" as const)),
          () => "word" as const,
        ),
        r.stop.stopped().then(() => "quit" as const),
        r.stop.preserved().then(() => "preserve" as const),
        handover,
        late("late" as const),
      ]);
      // Said once each time the server stops taking an adopted Run's renewals.
      const silent = renewed === "word";
      if (adopted !== undefined && (silent || renewed === "yes") && silent !== unanswered) {
        unanswered = silent;
        r.say(
          unanswered
            ? `run ${id} of ${name}: the renewal did not go through; the agent runs on and the renewal is tried again`
            : `run ${id} of ${name}: the renewal goes through again`,
        );
      }
      if (renewed === "yes") watch.confirmed(asked);
      else if (renewed === "no") out = { kind: "gone" };
      else if (renewed === "quit") out = { kind: "quit" };
      else if (renewed === "preserve") out = { kind: "preserve" };
      else if (renewed === "handover") out = { kind: "handover" };
      else if (renewed === "late") out = { kind: "unconfirmed" };
    }
    if (out.kind === "handover") {
      // An agent in the worker's pipes is preserved.
      if (!job.canHandOver(chosen.argv)) out = { kind: "preserve" };
      else {
        job.release();
        // Released before its agent started: the Git command that holds the preparation ends,
        // and the Run is preserved as far as it got (the next worker resumes or restarts it).
        if (!job.launched) abandon("the worker was drained during the Run's preparation");
        const done = await built.catch(() => undefined);
        if (handedOverJob(job)) {
          // Both bounded by the handover's budget: the records are kept whatever the server does.
          const by = performance.now() + HANDOVER_BUDGET_MS;
          await Promise.race([post.close(), Bun.sleep(HANDOVER_BUDGET_MS / 2)]);
          // Renewed just before this worker lets it go: the next one has a whole lease to adopt it.
          const last = await Promise.race([
            renewReleased(r, k),
            Bun.sleep(Math.max(by - performance.now(), 0)).then(() => "unanswered" as const),
          ]);
          if (last === "gone") {
            // Nobody may deliver it now: its agent stops, and its work is kept for the next Run.
            r.say(
              `run ${id} of ${name}: gone as it was handed over; its agent is stopped and nothing is sent`,
            );
            await goneAfterRelease(r, k);
            noteDrained("stopped", id);
            return "quit";
          }
          noteDrained("handed over", id);
          r.say(
            `run ${id} of ${name}: handed over; its agent runs on in its folder and the record is kept for the next worker${last === "unanswered" ? " (the last renewal got no answer; the next worker renews it first)" : ""}`,
          );
          return "quit";
        }
        // Released before its agent started (during its checkout or its prompt): no agent
        // starts, and the Run is preserved as far as it got, with its kept record and end key,
        // even though its build caught the preserve and made a failed end of it. Otherwise
        // the Run ended its work before the handover: that end is delivered.
        if (job.preserving && !endedWork(job)) out = { kind: "preserve" };
        else out = done ?? { kind: "quit" };
      }
    }
    // A hold met it before its agent started: its build caught that as a preserve.
    if (out.kind === "built" && heldBeforeStart(r, adopted !== undefined, job.launched)) {
      if (!endedWork(job)) out = { kind: "preserve" };
    }
    // A Run that goes on in its own folder (handed over, or preserved) and whose claim is
    // lost keeps its work like a preserve does: its agent is stopped cleanly, nothing is
    // dropped. So does every planning or review Run (shape, lead, Ticket review, plan review,
    // question review): a fresh one, or one that works on a carry-over it took, keeps what
    // its agent wrote for the next Run of its purpose and subject.
    const inPlace = adopted !== undefined || resumed || isPlanKept(k);
    if (out.kind === "preserve" || (out.kind === "gone" && inPlace)) preserving = true;
    if (out.kind !== "built") {
      // Whatever the Run runs ends now, with its process group.
      const why = {
        quit: "the Runner was stopped during the Run",
        preserve: PRESERVED,
        gone: "its claim could not be renewed in time",
        unconfirmed: "its claim could not be renewed in time",
      };
      cancel(why[out.kind]);
      if (!job.launched) abandon(why[out.kind]);
      const done = await built.catch(() => undefined);
      // The build ended its work before the preserve came (its folder went): that end is delivered.
      if (out.kind === "preserve" && done !== undefined && endedWork(job)) out = done;
    }
    // What the agent did last goes before the end, unless the server is away. A drain's
    // preserve waits for it no longer than a handover does.
    const closing = post.close();
    const wait = r.stop.isHandingOver ? HANDOVER_BUDGET_MS / 2 : 10_000;
    const refused =
      out.kind === "built" || out.kind === "quit" || out.kind === "preserve"
        ? await Promise.race([closing, Bun.sleep(wait).then(() => undefined)])
        : undefined;
    if (refused !== undefined)
      r.say(`run ${id}: the activity list was not fully taken (${refused}); the Run goes on`);
    if (out.kind === "built" && job.switchedOff !== undefined)
      return repeatOff(r, k, job.switchedOff);
    if (out.kind === "preserve") {
      // No agent ever started and no resume record was written (the Run had no checkout yet):
      // nothing is saved, and the next worker begins the Run again rather than failing it.
      const saved = savedOf(job);
      const fresh = !resumed && adopted === undefined && !job.launched;
      if (fresh && (saved === undefined || !("record" in saved))) kept.markRestart(r.state, k);
      preservedLine(r, k, job);
      noteDrained("preserved", id);
      // Kept by a hold: its claim is renewed until the worker drains (runner-hold.ts).
      return r.stop.isHeld ? holdLease(r, k, watch) : "quit";
    }
    if (out.kind === "gone") {
      // A Run that never delivers leaves the carry-over it took used; the reason goes in its salvage note.
      releaseGone(r, k);
      // Its delivery never comes: the work it saved is kept for the next Run of the Ticket.
      if (inPlace) await carryLost(r, k, GONE);
      const item = kept.runKind(k) === "runs" ? "Ticket" : "Request";
      r.say(
        `run ${id} of ${name}: stopped (the ${item} was moved or taken, or this device may not run); nothing is sent`,
      );
      await forget(r, k);
      return "ran";
    }
    if (out.kind === "unconfirmed") {
      r.say(
        `run ${id} of ${name}: stopped (its claim could not be renewed in time); the record is kept`,
      );
      return "ran";
    }
    // The Run is done and its end not kept yet: a crash here leaves a Run with no end (tests).
    if (out.kind === "built") r.endsAfter("built");
    const end =
      out.kind === "built" ? out.r[0] : { failed: "the Runner was stopped during the Run" };
    // A lead Run's end is one decision or a failure, read strictly: it carries no route.
    if (chosen.route !== undefined && !kept.isLead(k)) end.route = chosen.route;
    k.end = end;
    kept.keep(r.state, k);
    await settle(r, k);
    return out.kind === "quit" ? "quit" : "ran";
  } finally {
    offHold();
    chosen.release?.();
  }
}
