/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu --as project/agent host [--once]` (crates/hmu/src/host.rs): hosted
// mode with a headless CLI (`claude -p`, `codex exec`, …); the agent answers
// with no terminal open. The machine owner selects the program in its host
// policy. Each host has its own session and leases messages. A pass:
// 1. settle the answers earlier runs left (host-settle.ts): a message with a
//    kept answer is never run again;
// 2. for the first wake delivery from an admitted sender, urgent first, then
//    oldest first: take it (the lease), read it, reserve a run in the budget;
// 3. run the command (host-run.ts); while it runs the lease is renewed, and
//    when it can't be the run is stopped and nothing is posted;
// 4. keep the answer on disk (host-answers.ts), then settle it: reply in the
//    thread (a longer answer attached as a file), keyed by the delivery so a
//    retry never posts twice, and ack it.

import { messages } from "@hitmeup/client";
import { agentApi, type OwnSession } from "./agent.ts";
import type { Env } from "./env.ts";
import { Failure, fail } from "./failure.ts";
import { loadPolicy, mayWake } from "./hook-policy.ts";
import { pending } from "./hook-scan.ts";
import { parkedCount } from "./host-admin.ts";
import * as answers from "./host-answers.ts";
import { reserve, used } from "./host-budget.ts";
import { type HostConfig, hostConfigPath, loadHostConfig } from "./host-config.ts";
import { failed, keepLease, LOST, openHost, signedIn, takeFirst } from "./host-lease.ts";
import { holdLinked } from "./host-linked.ts";
import { hostPrompt } from "./host-prompt.ts";
import { nextWait, replyParts } from "./host-reply.ts";
import { failureKind, HEARTBEAT_MS, machine, program, Reporter } from "./host-report.ts";
import { runOnce } from "./host-run.ts";
import { settle } from "./host-settle.ts";
import { Stop } from "./host-stop.ts";
import { str } from "./json.ts";
import { replyChat, taskAnswer } from "./messages.ts";
import { laneRuntime, noteDrained, noteEmpty, noteTaken } from "./worker-lanes.ts";
import { current } from "./worker-scope.ts";

const POLL_MS = 2_000;
const SPENT_MS = 60_000;
const RENEW_MS = 180_000;

/** How a pass ended. */
type Pass = "handled" | "cut" | "idle" | "spent" | "quit";

const never = new Promise<never>(() => {});

/** One hosted agent on this machine, while it is served. */
export class Host {
  /** The next wait while the server is away (undefined: it is reachable). */
  down: number | undefined;

  constructor(
    readonly env: Env,
    readonly own: OwnSession,
    readonly rep: Reporter,
    readonly stop: Stop,
    readonly once: boolean,
    readonly addr: string,
    readonly cfg: HostConfig,
    readonly renewMs: number,
  ) {}

  get k() {
    return this.own.key;
  }

  say(line: string): void {
    this.env.out(`${line}\n`);
  }

  stopped(): "quit" {
    this.say("stopped: the host was stopped");
    return "quit";
  }

  drained(): "quit" {
    this.say("drained: the host takes no new answers");
    return "quit";
  }

  /** A local failure of the host's own files. */
  static config(e: unknown): Failure {
    return e instanceof Failure ? e : fail("client.config", (e as Error).message);
  }

  /** `$HMU_HOST_ENDS_AFTER` names a step the host ends after, as a crash there would (tests). */
  endsAfter(step: string): void {
    if (this.env.var("HMU_HOST_ENDS_AFTER") === step)
      throw fail("client.test", `ended after ${step}`);
  }

  /** The answer kept for message `id`, as it is on disk now. */
  keptFor(id: string): answers.Answer | undefined {
    try {
      return answers.get(this.env.configDir, this.k.agent_id, id);
    } catch (e) {
      throw Host.config(e);
    }
  }

  async forget(a: answers.Answer): Promise<void> {
    try {
      await answers.forget(this.env.configDir, this.k.agent_id, a);
    } catch (e) {
      throw Host.config(e);
    }
  }

  /**
   * The answers earlier runs left: each settled under its lease, taken again;
   * a parked one is left as it is. Their ids, and whether one was worked on.
   */
  async reconcile(): Promise<[Set<string>, boolean]> {
    let all: answers.Answer[];
    try {
      all = answers.all(this.env.configDir, this.k.agent_id);
    } catch (e) {
      throw Host.config(e);
    }
    const had = new Set<string>();
    let worked = false;
    for (const a of all) {
      had.add(a.id);
      if (this.stop.isSet || a.parked !== null) continue;
      let state: string;
      try {
        state = str(
          await messages.delivery(this.own.client, this.k.project_id, a.id, "take"),
          "state",
        );
      } catch (e) {
        const ce = e as { server?: { status: number }; code?: string };
        if (ce.server?.status === 404) await this.forget(a);
        else if (ce.code !== "delivery.taken") throw agentApi(e);
        continue;
      }
      if (state === "acked") await this.forget(a);
      else {
        const now = this.keptFor(a.id);
        if (now !== undefined) {
          worked = true;
          await settle(this, now);
        }
      }
      if (worked && this.once) break;
    }
    return [had, worked];
  }

  /** One pass; a failure is a failed step, and `run` decides what it asks for. */
  async pass(): Promise<Pass> {
    await signedIn(this.env, this.own);
    const project = this.k.project_id;
    const work0 = (
      await pending(this.own.client, project).catch((e) => Promise.reject(agentApi(e)))
    ).items;
    const [kept, worked] = await this.reconcile();
    // A drain takes no new answer; what reconcile settled above is recovery and was done.
    if (this.stop.isDraining && !this.stop.isSet) return this.drained();
    if (this.env.var("HMU_WORKER_RECOVER_ONLY") === "1") return "idle";
    if (this.stop.isSet) return this.stopped();
    if (worked && this.once) return "handled";
    const c = this.own.client;
    const [dir, agent] = [this.env.configDir, this.k.agent_id];
    let policy: ReturnType<typeof loadPolicy>;
    let runs: number;
    const now = this.env.now();
    try {
      policy = loadPolicy(dir, agent);
      runs = used(dir, agent, now);
    } catch (e) {
      throw Host.config(e);
    }
    let work = work0.filter((i) => mayWake(policy, i) && !kept.has(i.id));
    this.rep.wake(policy.wake_from);
    if (work.length > 0 && runs >= this.cfg.runs_per_hour) {
      this.rep.say(c, "waiting", undefined, runs);
      this.say(`${work.length} message(s) wait: ${this.cfg.runs_per_hour} runs in the last hour`);
      work = work.filter((i) => i.linked);
      if (work.length === 0) return "spent";
    }
    const taken = await takeFirst(c, project, work, this.stop).catch((e) =>
      Promise.reject(agentApi(e)),
    );
    if (taken === undefined) {
      if (this.stop.isSet) return this.stopped();
      if (this.stop.isDraining) return this.drained();
      this.rep.beat(c, runs);
      noteEmpty(undefined);
      return "idle";
    }
    const [item, takenAt] = taken;
    noteTaken();
    // A take that returned while the worker drained or held its long lanes (`--full` wait) starts
    // no chat agent: the stop's own way ends it, and the delivery's lease lapses unanswered.
    if (this.stop.noNewWork) {
      if (this.stop.isSet) return this.stopped();
      this.say(
        `stopped ${item.id}: the worker is draining; no answer is run and nothing is posted`,
      );
      noteDrained("stopped", `answer ${item.id}`);
      return "quit";
    }
    // Its answer may be kept by now (another host here ran it): settled, never run.
    const answer = this.keptFor(item.id);
    if (answer !== undefined) {
      await settle(this, answer);
      return this.stop.isSet ? this.stopped() : "handled";
    }
    // Read before a run is reserved: a server gone now costs no run.
    const m = await messages
      .getMessage(c, project, item.id)
      .catch((e) => Promise.reject(agentApi(e)));
    if (await holdLinked(this, c, m, item.id)) return "handled";
    let reserved: boolean;
    try {
      reserved = await reserve(dir, agent, now, this.cfg.runs_per_hour);
    } catch (e) {
      throw Host.config(e);
    }
    if (!reserved) {
      this.rep.say(c, "waiting", undefined, runs);
      this.say(`${item.id} waits: the hourly budget is spent`);
      return "spent";
    }
    let after = runs + 1;
    try {
      after = used(dir, agent, now);
    } catch {
      // For the report only.
    }
    this.rep.say(c, "running", item.id, after);
    const started = performance.now();
    // The run, the lease keeper and the stop run together.
    let finish = () => {};
    const done = new Promise<void>((r) => {
      finish = r;
    });
    let stopping = false;
    const keeper = keepLease(
      this.env,
      this.own,
      [project, item.id],
      [this.renewMs, takenAt],
      done,
      (cl) =>
        this.rep.runningBeat(cl, item.id, after, Math.floor((performance.now() - started) / 1000)),
    );
    const cancel = Promise.race([
      keeper.then((why) => (why === undefined ? never : why)),
      this.stop.stopped().then(() => {
        stopping = true;
        return "the host was stopped";
      }),
    ]);
    const text = hostPrompt(this.addr, m as Parameters<typeof hostPrompt>[1]);
    const chat = current()?.chat;
    const out = await (chat ? chat(this.cfg, text, cancel) : runOnce(this.cfg, text, cancel));
    // The keeper is told and finishes its current step (a renewal in flight completes).
    finish();
    await keeper;
    const secs = Math.floor((performance.now() - started) / 1000);
    // A stop during the run: it was cut; nothing is kept, posted or acked.
    if (stopping) {
      this.rep.ran(secs, "stopped before publishing");
      this.say(`stopped ${item.id}: the host was stopped; nothing posted`);
      noteDrained("stopped", `answer ${item.id}`);
      return "quit";
    }
    if (out.failed?.startsWith(LOST)) {
      this.rep.ran(secs, failureKind(out.failed));
      this.say(`stopped ${item.id}: ${out.failed}; nothing posted`);
      return "cut";
    }
    // The answer is on disk before anything else is done with it.
    const [body, full] = replyParts(out);
    const request: Record<string, unknown> = {
      chat: replyChat(m),
      body,
      reply_to: item.id,
      attachments: [],
    };
    const a2a = str((m as Record<string, unknown>).from, "kind") === "a2a";
    const task = taskAnswer(m, item.id, a2a, out.failed !== undefined);
    if (task !== undefined) request.request = task;
    const record: answers.Answer = {
      id: item.id,
      from: item.from,
      secs,
      failed: out.failed ?? null,
      request,
      full: full ?? null,
      sent: null,
      tried: false,
      tried_at: null,
      parked: null,
      rev: 0,
      born: 0,
      doubt: false,
    };
    let made: boolean;
    try {
      made = await answers.create(dir, agent, record);
    } catch (e) {
      throw Host.config(e);
    }
    if (!made) this.say(`${item.id}: an answer is kept for it already; this run's is dropped`);
    this.endsAfter("run");
    const settled = await settle(this, record);
    if (this.stop.isSet) return this.stopped();
    if (settled) this.rep.beat(this.own.client, after);
    return "handled";
  }

  /** Pass after pass until stopped (or once). */
  async run(): Promise<void> {
    const state = { resigned: false };
    for (;;) {
      if (this.stop.isSet) {
        this.stopped();
        return;
      }
      let pass: Pass | undefined;
      let error: Failure | undefined;
      try {
        pass = await this.pass();
      } catch (e) {
        error = agentApi(e);
      }
      // Reachable again once a whole pass went through.
      if ((pass === "handled" || pass === "idle" || pass === "spent") && this.down !== undefined) {
        this.down = undefined;
        this.say("the server is reachable again");
      }
      let wait: number;
      if (pass === "quit") return;
      if (pass === "handled" || pass === "cut") {
        if (this.once) return;
        state.resigned = false;
        continue;
      }
      if (pass === "idle") wait = POLL_MS;
      else if (pass === "spent") wait = SPENT_MS;
      else {
        const step = await failed(this.own, error as Failure, this.once, state);
        if (step.kind === "again") continue;
        if (step.kind === "end") throw step.failure;
        if (this.down === undefined)
          this.say(`the server is not reachable (${step.why}); trying again`);
        this.down = nextWait(this.down);
        if (await this.stop.sleep(this.env.sleep(this.down))) {
          this.stopped();
          return;
        }
        continue;
      }
      state.resigned = false;
      if (this.once) return;
      if (await this.stop.sleep(this.env.sleep(wait))) {
        this.stopped();
        return;
      }
    }
  }
}

/**
 * Serve `addr` as a hosted agent; with `once`, stop after one handled
 * message (or when nothing waits). SIGINT or SIGTERM at any point stops it.
 */
export async function serveHost(
  env: Env,
  addr: string,
  once: boolean,
  given?: Stop,
): Promise<void> {
  // A stop of its own when none is given (the worker gives its own to every lane).
  const stop = given ?? new Stop();
  using _ = given === undefined ? stop : undefined;
  const own = await openHost(env, addr, once, stop);
  if (own === undefined) return;
  const k = own.key;
  let cfg: HostConfig;
  try {
    cfg = loadHostConfig(hostConfigPath(env.configDir, k.project, k.agent), k.agent_id);
  } catch (e) {
    throw Host.config(e);
  }
  // In a worker the role's labels are the catalog's.
  if (current() !== undefined) delete cfg.provider;
  const ms = (name: string) => {
    const v = Number(env.var(name));
    return Number.isInteger(v) && v > 0 ? v : undefined;
  };
  const renew = ms("HMU_HOST_RENEW_MS") ?? RENEW_MS;
  const beat = ms("HMU_HOST_BEAT_MS") ?? HEARTBEAT_MS;
  const lane = laneRuntime();
  const rep =
    lane?.reporter ??
    new Reporter(k.project_id, k.agent_id, cfg, machine(env.var, env.hostname), beat);
  const h = new Host(env, own, rep, stop, once, addr, cfg, renew);
  const what =
    cfg.provider?.tool ??
    (cfg.command.length === 0 ? "the machine's agent catalog" : program(cfg.command));
  if (lane === undefined) h.say(`hosting ${addr} as session ${own.id}: ${what}`);
  else lane.reporter = rep;
  // Parked answers wait for the operator: said at each start.
  let parked: number | undefined;
  try {
    parked = parkedCount(env.configDir, k.agent_id);
  } catch (e) {
    throw Host.config(e);
  }
  if (parked !== undefined)
    h.say(`${parked} answer(s) are parked and wait for you: hmu --as ${addr} host --answers`);
  try {
    await h.run();
  } finally {
    // Every way out says "stopped" last, by the session's current client.
    if (lane === undefined) await rep.finish(own.client);
    else rep.laneIdle(own.client);
  }
}
