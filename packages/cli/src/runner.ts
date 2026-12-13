/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu --as project/agent runner [--once]` (crates/hmu/src/runner.rs and
// runner/drive.rs): this machine takes Tickets for the agent and does them
// as Runs. No mention starts a Run: the Runner claims what is Ready. A pass:
// 1. settle what an earlier pass left (an end not sent is sent, with its key; a
//    preserved Run goes on in its folder; a handed-over Run adopts its agent);
// 2. claim (the same key until a Run was kept for it);
// 3. do the Run; while it runs the claim is renewed, and the Run stops at
//    once when the server says it is gone, the Runner is stopped, or the
//    local deadline comes with no renewal confirmed;
// 4. keep the end; for a result, ask again that the Run is still this
//    Runner's, and only then put the commit on the Run's own ref;
// 5. send the end.

import { segment } from "@hitmeup/client";
import { delegation as delegationProto, maskRegistered } from "@hitmeup/proto";
import { agentApi, type OwnSession } from "./agent.ts";
import type { Env } from "./env.ts";
import { type Failure, fail } from "./failure.ts";
import { failed, openHost, runnerEnrollment, signedIn } from "./host-lease.ts";
import { nextWait } from "./host-reply.ts";
import { Stop } from "./host-stop.ts";
import { at, list, str } from "./json.ts";
import type { FileLock } from "./lock.ts";
import { blocked, currentReviewRouting, heldFamilies } from "./route.ts";
import { adoptKept } from "./runner-adopt.ts";
import { resumeHeld } from "./runner-carry.ts";
import {
  loadRunnerConfig,
  loadSlotConfig,
  type RunnerConfig,
  runnerConfigPath,
  runnerStateDir,
} from "./runner-config.ts";
import { convertKept } from "./runner-convert.ts";
import { coordinatePass } from "./runner-coordinate.ts";
import { answerJob } from "./runner-coordinate-answer.ts";
import { coordinateKept } from "./runner-coordinate-keep.ts";
import { doRun } from "./runner-drive.ts";
import { firstRenewal } from "./runner-first-renew.ts";
import { leadPass } from "./runner-lead-claim.ts";
import { leadRouter } from "./runner-lead-route.ts";
import { planLeadPass, planReviewPass } from "./runner-plan-claim.ts";
import { restartKept } from "./runner-restart.ts";
import { resumeKept } from "./runner-resume.ts";
import { sendSalvageNotices } from "./runner-salvage.ts";
import { forget, runGone, settle, settleQueuedSalvage } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { Watch } from "./runner-watch.ts";
import {
  currentLane,
  laneDir,
  laneRuntime,
  noteEmpty,
  noteTaken,
  noteWork,
} from "./worker-lanes.ts";
import { current, policyPath } from "./worker-scope.ts";

/** How often an idle Runner asks for work (ms). */
const POLL_MS = 5000;
export type Pass = "ran" | "idle" | "quit";

export class Runner {
  down: number | undefined;
  why: string | undefined;
  constructor(
    readonly env: Env,
    readonly own: OwnSession,
    readonly stop: Stop,
    readonly addr: string,
    readonly cfg: RunnerConfig,
    readonly state: string,
    readonly shape: boolean,
    readonly lock: FileLock,
    /** Whether this Runner is a reviewer's: it also takes plan reviews. */
    readonly reviews = false,
  ) {}

  /** What the last refused plan review claim said (said once). */
  planWhy: string | undefined;
  /** What the last refused lead claim said (said once). */
  leadWhy: string | undefined;
  /** What the last refused plan lead claim said (said once). */
  planLeadWhy: string | undefined;
  say(text: string): void {
    this.env.out(`${maskRegistered(text)}\n`);
  }
  get project(): string {
    return `/v1/projects/${segment(this.own.key.project_id)}`;
  }
  /** The tool the recipe names, else its program's name. */
  tool(): string {
    if (this.cfg.provider !== undefined) return this.cfg.provider.tool;
    const p = this.cfg.command[0];
    return p === undefined ? "the machine's agent catalog" : (p.split("/").pop() ?? "program");
  }

  /** How long a claim of `h` holds: the server's time, or a shorter one the owner set. */
  lease(h: unknown): number {
    const s = at(at(h, "run"), "lease_ms");
    const server = typeof s === "number" ? s : 600_000;
    const own = Number(this.env.var("HMU_RUNNER_LEASE_MS"));
    return Number.isInteger(own) && this.env.var("HMU_RUNNER_LEASE_MS") !== undefined
      ? Math.min(Math.max(own, 100), server)
      : server;
  }

  /** `$HMU_RUNNER_ENDS_AFTER` names a step the Runner ends after, as a crash there would (tests). */
  endsAfter(step: string): void {
    if (this.env.var("HMU_RUNNER_ENDS_AFTER") === step)
      throw fail("client.test", `ended after ${step}`);
  }

  async run(once: boolean): Promise<void> {
    const state = { resigned: false };
    for (;;) {
      if (this.stop.isSet) return this.say("stopped: the runner was stopped");
      let pass: Pass | undefined;
      let error: Failure | undefined;
      try {
        pass = await this.pass();
      } catch (e) {
        error = agentApi(e);
      }
      if (pass !== undefined && this.down !== undefined) {
        this.down = undefined;
        this.say("the server is reachable again");
      }
      let wait: number;
      if (pass === "quit") return;
      if (pass === "ran") {
        if (once) return;
        wait = 0;
      } else if (pass === "idle") {
        if (once) return;
        wait = POLL_MS;
      } else {
        const step = await failed(this.own, error as Failure, once, state);
        if (step.kind === "again") continue;
        if (step.kind === "end") throw step.failure;
        if (this.down === undefined)
          this.say(`the server is not reachable (${step.why}); trying again`);
        this.down = nextWait(this.down);
        wait = this.down;
      }
      state.resigned = false;
      if (await this.stop.sleep(this.env.sleep(wait)))
        return this.say("stopped: the runner was stopped");
    }
  }

  async pass(): Promise<Pass> {
    noteWork(undefined);
    // A preserve or a handover keeps every kept Run as it is: none is settled, nothing is claimed.
    if (this.stop.isPreserving || this.stop.isHandingOver) return "quit";
    await signedIn(this.env, this.own);
    await sendSalvageNotices(this);
    for (const k of kept.all(this.state)) {
      noteWork(kept.keptId(k) || undefined);
      if (k.withdraw) {
        await settle(this, k);
        return "idle";
      }
      if (await settleQueuedSalvage(this, k)) continue;
      // A preserved Run goes on in its folder, and a handed-over Run adopts its agent there,
      // each with its own end key and fence.
      // A handover record of another format is read by its envelope only and converted.
      const preserved =
        (await resumeKept(this, k)) ?? (await adoptKept(this, k)) ?? (await convertKept(this, k));
      if (preserved === "kept") continue;
      if (preserved !== undefined) return preserved;
      // A Run interrupted with a carry-over it took is done again, not settled as interrupted.
      const resumed = await resumeHeld(this, k);
      if (resumed === "kept") continue;
      if (resumed !== undefined) return resumed;
      // A Run a drain let go before its agent started begins again, not settled as interrupted.
      const again = await restartKept(this, k);
      if (again === "kept") continue;
      if (again !== undefined) return again;
      await settle(this, k);
    }
    // A coordinator job an earlier worker handed over or preserved goes on the same way.
    if (this.shape) {
      const job = await coordinateKept(this, answerJob);
      if (job !== undefined && job !== "kept") return job;
    }
    noteWork(undefined);
    const recoveryOnly = this.env.var("HMU_WORKER_RECOVER_ONLY") === "1";
    const claimFile = this.shape ? "shape-claim.json" : "claim.json";
    const planReplay =
      this.reviews && (await Bun.file(`${this.state}/${kept.PLAN_ASKING}`).exists());
    // Only a Coordinator with a chooser of the lead's model takes lead Runs (leadPass),
    // so only it replays their claims.
    const leadReplay =
      this.shape &&
      leadRouter(this.env) !== undefined &&
      (await Bun.file(`${this.state}/${kept.LEAD_ASKING}`).exists());
    // A Coordinator also leads the plans whose reviews reached the limit.
    const planLeadReplay =
      this.shape && (await Bun.file(`${this.state}/${kept.PLAN_LEAD_ASKING}`).exists());
    const replay =
      planReplay ||
      leadReplay ||
      planLeadReplay ||
      (await Bun.file(`${this.state}/${claimFile}`).exists());
    if (recoveryOnly && !replay && !this.stop.isDraining) return "idle";
    if (this.stop.isSet) return "quit";
    // A drain takes no new claim; the replay of a claim already made is recovery and goes on.
    const drained = () => {
      if (!this.stop.isDraining || replay) return false;
      this.say("drained: the runner takes no new work");
      return true;
    };
    if (drained()) return "quit";
    if (!recoveryOnly && !this.stop.isDraining) {
      const why = await blocked(this.env.now());
      // A drain asked for while blocked() was pending must still stop the claim.
      if (drained()) return "quit";
      if (why !== undefined) {
        const runtime = laneRuntime();
        if (runtime !== undefined) runtime.refusal(why);
        else if (this.why !== why) this.say(`nothing taken: ${why}`);
        this.why = why;
        return "idle";
      }
    }
    // A Coordinator first answers the question another project's planner asked
    // in an ask thread of this project; then it shapes Requests.
    if (this.shape && !replay && !recoveryOnly && (await coordinatePass(this))) return "ran";
    // The Coordinator also leads the Tickets whose reviews could not settle them.
    if (this.shape) {
      const taken = await leadPass(this, recoveryOnly || this.stop.isDraining, leadReplay);
      if (taken !== undefined) return taken;
      const plan = await planLeadPass(this, recoveryOnly || this.stop.isDraining, planLeadReplay);
      if (plan !== undefined) return plan;
    }
    // A reviewer agent also takes the plan of a Request that waits for a review.
    if (this.reviews) {
      const taken = await planReviewPass(this, recoveryOnly || this.stop.isDraining, planReplay);
      if (taken !== undefined) return taken;
    }
    const make = (key: string) => {
      const allowed = Object.entries(this.cfg.profiles).flatMap(([name, p]) =>
        Object.entries(this.cfg.repos).map(([repo, r]) => ({
          repo,
          url: r.url,
          base: r.base,
          profile: name,
          rev: p.rev,
          sha256: p.sha256,
        })),
      );
      const body: Record<string, unknown> = { key, machine: this.env.hostname, allowed };
      if (this.cfg.provider !== undefined) body.provider = this.cfg.provider;
      return body;
    };
    const body = this.shape ? kept.shapeAsking(this.state, make) : kept.asking(this.state, make);
    // In the worker a claim names no provider; one an older worker made is replayed as it was.
    if (
      current() === undefined &&
      JSON.stringify(body.provider ?? null) !== JSON.stringify(this.cfg.provider ?? null)
    ) {
      throw fail(
        "client.config",
        "The pending claim has different provider labels. Restore the policy that made the claim before resuming.",
      );
    }
    const next = () => (this.shape ? kept.nextShapeClaim(this.state) : kept.nextClaim(this.state));
    const replayOnly = recoveryOnly || this.stop.isDraining;
    const path = `${this.project}/${this.shape ? "shape-runs" : "runs"}/claim${replayOnly ? "?replay_only=true" : ""}`;
    // A drain that came while this pass waited sends no claim, not even a replay.
    if (this.stop.claimsNothing) return "quit";
    const claimAsked = performance.now();
    let h: Record<string, unknown>;
    try {
      // Review availability is recomputed on each claim, outside the replay key.
      const now = this.env.now();
      const review = replayOnly || this.shape ? undefined : currentReviewRouting(now);
      const held = review !== undefined || replayOnly || this.shape ? {} : heldFamilies(now);
      const sent = {
        ...body,
        ...(Object.keys(held).length ? { held } : {}),
        ...(review === undefined ? {} : { review_routing: review }),
      };
      h = (await this.own.client.call("POST", path, { body: sent })) as Record<string, unknown>;
    } catch (e) {
      // The key's Run is over: the key is spent.
      if (runGone(e)) {
        next();
        if (!replayOnly) noteEmpty(undefined);
        return "idle";
      }
      throw agentApi(e);
    }
    if ((h.run ?? null) === null) {
      next();
      const why = typeof h.why === "string" ? h.why : undefined;
      // A worker lane hands the reason to the scheduler, which says it once for the whole role.
      const taken = !replayOnly && noteEmpty(why);
      if (!taken && why !== undefined && why !== this.why) this.say(`nothing taken: ${why}`);
      this.why = why;
      return "idle";
    }
    this.why = undefined;
    return this.take(h, claimAsked, next);
  }

  /** Keep the Run of claim answer `h` (asked at `claimAsked`), renew it once, and do it; `next` spends the claim key. */
  async take(h: Record<string, unknown>, claimAsked: number, next: () => void): Promise<Pass> {
    noteTaken(str(h.run, "id"));
    const lease = this.lease(h);
    const remaining = at(h.run, "lease_remaining_ms");
    const renewBy = claimAsked + (typeof remaining === "number" ? remaining : 0);
    const k: kept.Kept = {
      handoff: h,
      end_key: kept.randomHex(16),
      end: null,
      push_refusals: 0,
      last_push_refusal: null,
    };
    kept.keep(this.state, k);
    noteWork(kept.keptId(k) || undefined);
    next();
    // A replay may carry only the tail of its original lease.
    const asked = performance.now();
    // A handover or a preserve is not held up by it: the Run begins again (runner-first-renew.ts).
    const renewed = await firstRenewal(this, k, renewBy);
    if (renewed === "stop") return "quit";
    if (renewed === "held") return doRun(this, k, new Watch(asked, lease));
    if (renewed === "late") {
      this.say(`run ${kept.keptId(k)}: the renewal did not answer; the record is kept`);
      return "ran";
    }
    if (!renewed) {
      await forget(this, k);
      return "ran";
    }
    return doRun(this, k, new Watch(asked, lease));
  }
}

/** Serve `addr` as a Runner; with `once`, stop after one Run (or when nothing is Ready). */
export async function serveRunner(
  env: Env,
  addr: string | undefined,
  once: boolean,
  shape: boolean,
  delegated: boolean,
  given?: Stop,
  reviews = false,
): Promise<void> {
  if (addr === undefined)
    throw fail("client.usage", "which agent? `hmu --as project/agent runner`.");
  // A stop of its own when none is given (the worker gives its own to every lane).
  const stop = given ?? new Stop();
  using _ = given === undefined ? stop : undefined;
  const own = await openHost(env, addr, once, stop);
  if (own === undefined) return;
  const k = own.key;
  let cfg: RunnerConfig;
  try {
    const load = current() !== undefined ? loadSlotConfig : loadRunnerConfig;
    cfg = load(policyPath(runnerConfigPath(env.configDir, k.project, k.agent)), k.agent_id);
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
  if (current() !== undefined) delete cfg.provider;
  if (delegated) env.out(`${delegationProto.CONSENT_REQUIRED}\n`);
  // A lane of the worker has a folder of its own beside the role's.
  const state = laneDir(
    cfg.state_dir ?? runnerStateDir(env.configDir, k.project, k.agent),
    currentLane(),
  );
  let lock: FileLock;
  try {
    lock = kept.lockState(state);
  } catch (e) {
    throw fail("client.config", (e as Error).message);
  }
  using _lock = lock;
  // Only a live enrollment of this device authorizes work.
  const listed = await runnerEnrollment(env, own, `/v1/projects/${segment(k.project_id)}/runners`);
  const mine = list(listed, "items").some(
    (x) => str(x, "agent_id") === k.agent_id && str(x, "device_id") === k.device_id,
  );
  if (!mine) {
    throw fail(
      "client.runner",
      `This device needs approval from a project owner or admin: hmu -p ${k.project} runner allow ${k.agent} --device ${k.device_id}`,
    );
  }
  const r = new Runner(env, own, stop, addr, cfg, state, shape, lock, reviews);
  if (laneRuntime() === undefined) r.say(`running ${addr} as session ${own.id}: ${r.tool()}`);
  await r.run(once);
}
