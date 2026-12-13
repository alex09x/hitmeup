/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a host says about how its agent runs (crates/hmu/src/host_report.rs;
// `PUT …/agents/{a}/runtime`): hosted, on this machine, the program's name
// (never its arguments: they may hold keys), the folder only if the policy
// shares it, the limits, whose messages start a run, the state and the last
// run as it was published.
//
// Off the work path: a report is handed to a sender that keeps only the
// newest and gives each request a few seconds; a slow or missing route never
// holds a run, its lease or a stop. A report, never a control.

import { basename } from "node:path";
import { type Client, segment } from "@hitmeup/client";
import type { HostConfig } from "./host-config.ts";

/** How often an idle host says it is still there (ms). */
export const HEARTBEAT_MS = 60_000;
/** How long one report may take (ms). */
const SEND_MS = 5_000;

type Report = Record<string, unknown>;

const within = (p: Promise<unknown>, ms: number) =>
  Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);

export class Reporter {
  readonly #path: string;
  readonly #base: Report;
  #lastSent: number | undefined;
  #lastRun: Report | undefined;
  #seq = 0;
  #lastState = "";
  #lastRuns = 0;
  #runS: number | undefined;
  #runMessage: string | undefined;
  /** The newest report not sent yet, and whether the sender is busy. */
  #pending: [Client, Report] | undefined;
  #sending: Promise<void> | undefined;

  /** Reports for agent `agentId` of project `projectId`, run under `cfg` on `machine`. */
  constructor(
    projectId: string,
    agentId: string,
    cfg: HostConfig,
    machine: string,
    readonly heartbeatMs = HEARTBEAT_MS,
    private readonly clock: () => number = () => performance.now(),
  ) {
    this.#path = `/v1/projects/${segment(projectId)}/agents/${segment(agentId)}/runtime`;
    this.#base = {
      mode: "hosted",
      machine,
      timeout_s: cfg.timeout_s,
      runs_per_hour: cfg.runs_per_hour,
      heartbeat_s: Math.max(Math.floor(heartbeatMs / 1000), 1),
    };
    // A worker's chat role has no command: its agents are the catalog's.
    if (cfg.command.length > 0) this.#base.program = program(cfg.command);
    if (cfg.share_folder) this.#base.cwd = cfg.cwd;
    if (cfg.provider !== undefined) this.#base.provider = cfg.provider;
  }

  /** The report for `state` (`message`: the one being run). */
  report(state: string, message: string | undefined, runs: number): Report {
    const r: Report = { ...this.#base, state, runs_last_hour: runs };
    if (message !== undefined) r.message_id = message;
    if (this.#lastRun !== undefined) r.last_run = this.#lastRun;
    // The number of this report in its session: the server never takes an older one after a newer.
    r.seq = this.#seq;
    if (state === "running") r.run_s = this.#runS ?? 0;
    return r;
  }

  /** Say `state`: handed to the sender at once; never waits. */
  say(c: Client, state: string, message: string | undefined, runs: number): void {
    this.#seq += 1;
    this.#lastRuns = runs;
    // A run's age is its own: another message starts at 0.
    if (state !== "running" || message !== this.#runMessage) this.#runS = undefined;
    this.#runMessage = message;
    this.#pending = [c, this.report(state, message, runs)];
    this.#lastSent = this.clock();
    this.#lastState = state;
    this.#sending ??= this.#drain();
  }

  async #drain(): Promise<void> {
    while (this.#pending !== undefined) {
      const [c, r] = this.#pending;
      this.#pending = undefined;
      await within(c.call("PUT", this.#path, { body: r }), SEND_MS);
    }
    this.#sending = undefined;
  }

  /** The local wake policy now (undefined: anyone; empty: nobody); a change is said at once. */
  wake(wakeFrom: string[] | undefined): void {
    let w: string | string[] = wakeFrom ?? "anyone";
    if (wakeFrom !== undefined && wakeFrom.length === 0) w = "nobody";
    if (JSON.stringify(this.#base.wake_from) !== JSON.stringify(w)) {
      this.#base.wake_from = w;
      this.#lastSent = undefined;
    }
  }

  #due(): boolean {
    return this.#lastSent === undefined || this.clock() - this.#lastSent >= this.heartbeatMs;
  }

  /** Idle: said at once after another state, else when the last report is a heartbeat old. */
  beat(c: Client, runs: number): void {
    if (this.#lastState !== "idle" || this.#due()) this.say(c, "idle", undefined, runs);
  }

  /** Still running `message` after `runS` seconds: said again on each heartbeat. */
  runningBeat(c: Client, message: string, runs: number, runS: number): void {
    if (!this.#due()) return;
    if (this.#runMessage === message) this.#runS = runS;
    this.say(c, "running", message, runs);
  }

  /** A run ended after `secs`: `outcome` is what was published (undefined: answered). */
  ran(secs: number, outcome?: string): void {
    const ok = outcome === undefined;
    let note = "answered";
    if (!ok) note = outcome.trim() === "" ? "did not answer" : outcome;
    this.#lastRun = { secs, ok, note };
    this.#lastSent = undefined;
  }

  /** A worker lane has finished its pass; a waiting lane keeps its reason and heartbeat. */
  laneIdle(c: Client): void {
    if (this.#lastState === "running") this.say(c, "idle", undefined, this.#lastRuns);
  }

  /** On exit: "stopped", waited for long enough to drain a report on its way and send this one. */
  async finish(c: Client): Promise<void> {
    this.say(c, "stopped", undefined, this.#lastRuns);
    const sending = this.#sending;
    if (sending !== undefined) await within(sending, SEND_MS * 2);
  }
}

/** What a run's failure says in a report: its kind only, never the run's output after it. */
export function failureKind(f: string): string {
  if (f.startsWith("cannot start")) return "the program could not start";
  const i = f.indexOf("): ");
  const kind =
    f.startsWith("the run failed (") && i >= 0 ? f.slice(0, i + 1) : (f.split(": ")[0] ?? f);
  return [...kind].slice(0, 120).join("");
}

/** What became of a run whose reply the server answered; undefined: answered. */
export function published(
  refused: string | undefined,
  failed: string | undefined,
  proposed: boolean,
) {
  if (refused !== undefined) return `not answered: ${refused}`;
  if (failed !== undefined) return failureKind(failed);
  if (proposed) return "proposed: the chat's keeper decides whether it is posted";
  return undefined;
}

/** The program's name, never its folders or its arguments. */
export const program = (command: string[]) => basename(command[0] ?? "");

/** This machine's name, as the device list says it. */
export function machine(v: (k: string) => string | undefined, hostname: string): string {
  return (
    [v("HOSTNAME"), v("COMPUTERNAME"), hostname]
      .find((h) => h !== undefined && h.trim() !== "")
      ?.trim() ?? "this machine"
  );
}
