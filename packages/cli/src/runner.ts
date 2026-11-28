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
// 1. settle what an earlier pass left (an end not sent is sent, with its key);
// 2. claim (the same key until a Run was kept for it);
// 3. do the Run; while it runs the claim is renewed, and the Run stops at
//    once when the server says it is gone, the Runner is stopped, or the
//    local deadline comes with no renewal confirmed;
// 4. keep the end; for a result, ask again that the Run is still this
//    Runner's, and only then put the commit on the Run's own ref;
// 5. send the end.

import { type Client, segment } from "@hitmeup/client";
import { delegation as delegationProto } from "@hitmeup/proto";
import { agentApi, type OwnSession } from "./agent.ts";
import type { Env } from "./env.ts";
import { type Failure, fail } from "./failure.ts";
import { failed, openHost, signedIn } from "./host-lease.ts";
import { nextWait } from "./host-reply.ts";
import { Stop } from "./host-stop.ts";
import { at, list, str } from "./json.ts";
import type { FileLock } from "./lock.ts";
import { blocked, choose, RefusedError } from "./route.ts";
import { streams } from "./run-activity.ts";
import { build, handoffDenied } from "./runner-build.ts";
import {
  loadRunnerConfig,
  type RunnerConfig,
  runnerConfigPath,
  runnerStateDir,
} from "./runner-config.ts";
import { Job } from "./runner-job.ts";
import { forget, renew, runGone, settle } from "./runner-settle.ts";
import * as kept from "./runner-state.ts";
import { Watch } from "./runner-watch.ts";
import { currentLane, laneDir } from "./worker-lanes.ts";
import { current, policyPath } from "./worker-scope.ts";

/** How often an idle Runner asks for work (ms). */
const POLL_MS = 5000;

type Pass = "ran" | "idle" | "quit";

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
  ) {}

  say(text: string): void {
    this.env.out(`${text}\n`);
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
    await signedIn(this.env, this.own);
    for (const k of kept.all(this.state)) await settle(this, k);
    const recoveryOnly = this.env.var("HMU_WORKER_RECOVER_ONLY") === "1";
    const claimFile = this.shape ? "shape-claim.json" : "claim.json";
    if (recoveryOnly && !(await Bun.file(`${this.state}/${claimFile}`).exists())) return "idle";
    if (this.stop.isSet) return "quit";
    if (!recoveryOnly) {
      const why = await blocked(this.env.now());
      if (why !== undefined) {
        if (this.why !== why) this.say(`nothing taken: ${why}`);
        this.why = why;
        return "idle";
      }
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
    const path = `${this.project}/${this.shape ? "shape-runs" : "runs"}/claim${recoveryOnly ? "?replay_only=true" : ""}`;
    const claimAsked = performance.now();
    let h: Record<string, unknown>;
    try {
      h = (await this.own.client.call("POST", path, { body })) as Record<string, unknown>;
    } catch (e) {
      // The key's Run is over: the key is spent.
      if (runGone(e)) {
        next();
        return "idle";
      }
      throw agentApi(e);
    }
    if ((h.run ?? null) === null) {
      next();
      const why = typeof h.why === "string" ? h.why : undefined;
      if (why !== undefined && why !== this.why) this.say(`nothing taken: ${why}`);
      this.why = why;
      return "idle";
    }
    this.why = undefined;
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
    next();
    // A replay may carry only the tail of its original lease.
    const asked = performance.now();
    const renewed = await Promise.race([
      renew(this, k),
      this.stop.stopped().then(() => "stop" as const),
      Bun.sleep(Math.max(renewBy - performance.now(), 0)).then(() => "late" as const),
    ]);
    if (renewed === "stop") return "quit";
    if (renewed === "late") {
      this.say(`run ${kept.keptId(k)}: the renewal did not answer; the record is kept`);
      return "ran";
    }
    if (!renewed) {
      await forget(this, k);
      return "ran";
    }
    return this.doRun(k, new Watch(asked, lease));
  }

  /** Report the agent's activity in order, apart from the Run; the first report is the route. */
  #poster(k: kept.Kept, route: unknown) {
    const path = `${this.project}/${kept.isShape(k) ? "shape-runs" : "runs"}/${kept.keptId(k)}/activity`;
    const fence = at(k.handoff.run, "fence");
    const queue: Record<string, unknown>[] = route === undefined ? [] : [{ fence, route }];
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
        const c: Client = this.own.client;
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
        queue.push(source !== undefined ? { fence, source, entries } : { fence, entries });
        wake();
      },
      close: () => {
        closed = true;
        wake();
        return task;
      },
    };
  }

  async doRun(k: kept.Kept, watch: Watch): Promise<Pass> {
    const name = kept.keptName(k);
    const id = kept.keptId(k);
    const denied = handoffDenied(this.cfg, k.handoff);
    if (denied !== undefined) {
      this.say(`run ${id} of ${name}: ${denied}`);
      k.end = { failed: denied };
      kept.keep(this.state, k);
      await settle(this, k);
      return "ran";
    }
    let chosen: Awaited<ReturnType<typeof choose>>;
    try {
      chosen = await choose(this.cfg.command, k.handoff, this.env.now());
    } catch (e) {
      if (!(e instanceof RefusedError)) throw e;
      this.say(`run ${id} of ${name}: ${e.refused.said}`);
      k.end = { failed: `Waiting for an agent: ${e.refused.kept}` };
      kept.keep(this.state, k);
      await settle(this, k, e.refused.said);
      // Not at once again: the Ticket waits and the poll paces it.
      return "idle";
    }
    try {
      const r = chosen.route;
      if (r !== undefined) {
        const how =
          r.source === "jev" && r.confidence !== undefined
            ? `chosen by Jev, confidence ${r.confidence.toFixed(2)}`
            : "the first suitable agent's fallback model";
        this.say(
          `run ${id} of ${name}: started with ${r.tool} ${r.model}${r.effort !== undefined ? ` effort ${r.effort}` : ""} (${how})`,
        );
      } else this.say(`run ${id} of ${name}: started`);
      const cfg = { ...this.cfg };
      if (chosen.acp && !streams(chosen.argv)) cfg.protocol = "acp";
      const poster = this.#poster(k, chosen.route);
      let cancel: (why: string) => void = () => {};
      const ended = new Promise<string>((res) => {
        cancel = res;
      });
      const managed = this.env.var("HMU_WORKER_RECOVER_ONLY") !== undefined;
      const job = new Job({
        cfg,
        state: this.state,
        addr: this.addr,
        handoff: k.handoff,
        argv: chosen.argv,
        limits: this.env.configDir,
        managed,
        activity: poster.send,
        ...(chosen.want ? { want: chosen.want } : {}),
        cancel: ended,
      });
      const built = build(job).then((r) => ({ kind: "built" as const, r }));
      type Out =
        | { kind: "built"; r: Awaited<ReturnType<typeof build>> }
        | { kind: "quit" | "gone" | "unconfirmed" };
      let out: Out | undefined;
      while (out === undefined) {
        const step = await Promise.race([
          built,
          this.stop.stopped().then(() => ({ kind: "quit" as const })),
          Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => ({
            kind: "unconfirmed" as const,
          })),
          this.env.sleep(watch.every).then(() => ({ kind: "tick" as const })),
        ]);
        if (step.kind !== "tick") {
          out = step;
          break;
        }
        const asked = performance.now();
        const renewed = await Promise.race([
          renew(this, k).then(
            (v) => (v ? ("yes" as const) : ("no" as const)),
            () => "word" as const,
          ),
          this.stop.stopped().then(() => "quit" as const),
          Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => "late" as const),
        ]);
        if (renewed === "yes") watch.confirmed(asked);
        else if (renewed === "no") out = { kind: "gone" };
        else if (renewed === "quit") out = { kind: "quit" };
        else if (renewed === "late") out = { kind: "unconfirmed" };
      }
      if (out.kind !== "built") {
        // Whatever the Run runs ends now, with its process group.
        cancel(
          out.kind === "quit"
            ? "the Runner was stopped during the Run"
            : "its claim could not be renewed in time",
        );
        await built.catch(() => {});
      }
      const refused =
        out.kind === "built" || out.kind === "quit"
          ? await Promise.race([poster.close(), Bun.sleep(10_000).then(() => undefined)])
          : (poster.close(), undefined);
      if (refused !== undefined)
        this.say(`run ${id}: the activity list was not fully taken (${refused}); the Run goes on`);
      if (out.kind === "gone") {
        const item = kept.isShape(k) ? "Request" : "Ticket";
        this.say(
          `run ${id} of ${name}: stopped (the ${item} was moved or taken, or this device may not run); nothing is sent`,
        );
        await forget(this, k);
        return "ran";
      }
      if (out.kind === "unconfirmed") {
        this.say(
          `run ${id} of ${name}: stopped (its claim could not be renewed in time); the record is kept`,
        );
        return "ran";
      }
      const end =
        out.kind === "built" ? out.r[0] : { failed: "the Runner was stopped during the Run" };
      if (chosen.route !== undefined) end.route = chosen.route;
      k.end = end;
      kept.keep(this.state, k);
      await settle(this, k);
      return out.kind === "quit" ? "quit" : "ran";
    } finally {
      chosen.release?.();
    }
  }
}

/** Serve `addr` as a Runner; with `once`, stop after one Run (or when nothing is Ready). */
export async function serveRunner(
  env: Env,
  addr: string | undefined,
  once: boolean,
  shape: boolean,
  delegated: boolean,
  stop = new Stop(),
): Promise<void> {
  if (addr === undefined)
    throw fail("client.usage", "which agent? `hmu --as project/agent runner`.");
  using _ = stop;
  const own = await openHost(env, addr, once, stop);
  if (own === undefined) return;
  const k = own.key;
  let cfg: RunnerConfig;
  try {
    cfg = loadRunnerConfig(
      policyPath(runnerConfigPath(env.configDir, k.project, k.agent)),
      k.agent_id,
    );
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
  let listed: unknown;
  try {
    listed = await own.client.call("GET", `/v1/projects/${segment(k.project_id)}/runners`);
  } catch (e) {
    throw agentApi(e);
  }
  const mine = list(listed, "items").some(
    (x) => str(x, "agent_id") === k.agent_id && str(x, "device_id") === k.device_id,
  );
  if (!mine) {
    throw fail(
      "client.runner",
      `This device needs approval from a project owner or admin: hmu -p ${k.project} runner allow ${k.agent} --device ${k.device_id}`,
    );
  }
  const r = new Runner(env, own, stop, addr, cfg, state, shape, lock);
  r.say(`running ${addr} as session ${own.id}: ${r.tool()}`);
  await r.run(once);
}
