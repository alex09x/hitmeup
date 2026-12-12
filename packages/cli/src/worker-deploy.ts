/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The deploy lane of the worker pass (no Rust counterpart). It is no agent
// Run and is not counted as one. Each time it is due, it lists the deploys
// waiting for this machine, and for each: a rule not approved on this machine
// is said once and nothing runs (the deploy stays as it is); else it claims the
// deploy (a red or unknown CI refuses it there), waits for the quiet window,
// runs the steps (worker-deploy-steps.ts) and reports the outcome with every
// step's bounded log. While it waits it sets and clears the hold on new Runs
// (`Lanes.holdNew`) by the quiet window's rule; the hold is cleared whenever
// the lane ends, whatever the outcome. A stopping worker ends the wait and
// reports the deploy as failed, as nothing ran. Everything it runs is the
// project's rule, approved here (`hmu worker trust deploy`).

import { existsSync } from "node:fs";
import { type Client, deploys } from "@hitmeup/client";
import type { deploy } from "@hitmeup/proto";
import type { Stop } from "./host-stop.ts";
import { configsOf } from "./repo-places.ts";
import { guardHistory } from "./route-history-guard.ts";
import { Git } from "./runner-git.ts";
import { localPath, storeOf } from "./runner-store.ts";
import { login } from "./worker-auth.ts";
import { boundReport, type Unsent } from "./worker-deploy-report.ts";
import { type Ended, runSteps, type StepPlace } from "./worker-deploy-steps.ts";
import { deployDigest, notApproved } from "./worker-deploy-trust.ts";
import type { Lanes } from "./worker-lane-set.ts";
import { loadPolicy } from "./worker-policy.ts";
import { quiet } from "./worker-quiet.ts";
import { loadMachine, stateDir } from "./worker-state.ts";

/** How often the worker looks for deploys waiting for it (ms). */
export const DEPLOYS_CHECK_MS = 15_000;
/** How often the wait looks at the active Runs (ms). */
export const QUIET_POLL_MS = 1_000;

const looked = new Map<string, number>();

/** Whether the deploy lane of worker `config` is due at `now`; it is then counted as looked at. */
export function deploysDue(config: string, now: number): boolean {
  const last = looked.get(config);
  if (last !== undefined && now - last < DEPLOYS_CHECK_MS) return false;
  looked.set(config, now);
  return true;
}

/** What a caller (a test) may change: the clock, the sleep, the poll and the limits of a step. */
export interface DeployOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  /** A client with a new session (the machine's own login without it). */
  renew?: () => Promise<Client>;
  place?: Partial<Pick<StepPlace, "timeoutMs" | "maxOutput" | "checkoutRoot" | "git">>;
}

const short = (sha: string) => sha.slice(0, 12);
const REPORT_TRIES = 3;
const REPORT_RETRY_MS = 1_000;

/** Where this machine holds the repository of a deploy: its shared clone, and a folder for the commands. */
function placeOf(
  config: string,
  job: deploys.DeployJob,
): Pick<StepPlace, "store" | "cwd" | "git" | "upstream"> {
  for (const cfg of configsOf(config, job.project)) {
    try {
      const store = storeOf(cfg, job.repo);
      const b = cfg.repos[job.repo];
      const folder = b?.folder ?? (b === undefined ? undefined : localPath(b.url));
      return {
        store,
        cwd: folder !== undefined && existsSync(folder) ? folder : stateDir(config),
        git: new Git(["PATH", "HOME", ...cfg.git_env]),
        // The commit may have landed upstream after the clone's last fetch.
        ...(b === undefined ? {} : { upstream: { url: b.url, base: b.base } }),
      };
    } catch {
      // Not this configuration's repository: the next one may hold it.
    }
  }
  return { store: undefined, cwd: stateDir(config), git: new Git(["PATH", "HOME"]) };
}

/**
 * A client with a session of its own for the machine: the one the pass made may
 * be older than the session lasts (a quiet wait or a command can outlast it).
 * Where no session can be made the client given stays.
 */
async function fresh(c: Client, config: string, opts: DeployOptions): Promise<Client> {
  try {
    if (opts.renew !== undefined) return await opts.renew();
    const m = loadMachine(config);
    if (m === undefined || m.worker_id === "") return c;
    return (await login(m))[0];
  } catch {
    return c;
  }
}

/** How the wait ended: the machine is quiet, the limit came, or the worker stopped. */
type Waited = "go" | "limit" | "stopped";

/** The hold this lane put on new Runs: only what it set, it clears (a hold of another origin stays). */
class Hold {
  on = false;
  constructor(readonly lanes: Lanes) {}

  set(want: boolean): void {
    if (want) this.lanes.holdNew = true;
    else if (this.on) this.lanes.holdNew = false;
    this.on = want;
  }
}

/** Wait for the quiet window, setting and clearing the hold on new Runs as its rule says. */
async function waitQuiet(
  lanes: Lanes,
  hold: Hold,
  q: deploys.Quiet,
  stop: Stop | undefined,
  clock: () => number,
  sleep: (ms: number) => Promise<void>,
  pollMs: number,
): Promise<Waited> {
  const began = clock();
  for (;;) {
    if (stop?.isSet === true) return "stopped";
    const waited = (clock() - began) / 1000;
    const state = quiet({
      active: lanes.runLanes(),
      threshold: q.threshold,
      waited,
      limit: q.limit_s,
      holdLast: q.hold_last_s,
    });
    hold.set(state === "hold");
    if (state === "go" || state === "limit") return state;
    // Wake at the next mark too: where the hold begins, and the limit.
    const marks = [q.limit_s - waited];
    if (q.hold_last_s > 0 && waited < q.limit_s - q.hold_last_s)
      marks.push(q.limit_s - q.hold_last_s - waited);
    const ms = Math.max(1, Math.min(pollMs, ...marks.map((s) => s * 1000)));
    if (stop === undefined) await sleep(ms);
    else await stop.sleep(sleep(ms));
  }
}

/**
 * Send a finished report on a new session; a failed call is tried again a few
 * times, each on a new session, with the same report (nothing is run again).
 * A report still not acknowledged stays on the lane set for a later pass, so
 * the finished outcome is never lost. True when the server applied it.
 */
async function send(
  c: Client,
  config: string,
  lanes: Lanes,
  u: Unsent,
  log: (line: string) => void,
  opts: DeployOptions,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  lanes.deployUnsent.set(u.id, u);
  let session = await fresh(c, config, opts);
  for (let i = 1; ; i++) {
    try {
      const answer = await deploys.reportDeploy(session, u.project, u.id, u.body);
      lanes.deployUnsent.delete(u.id);
      log(`deploy of ${u.project} at ${short(u.commit)}: ${answer.deploy.state}`);
      return answer.applied;
    } catch (e) {
      if (i >= REPORT_TRIES) {
        if (!u.said) {
          u.said = true;
          log(
            `deploy of ${u.project} at ${short(u.commit)} is finished but its report was not accepted; it is sent again at a later pass: ${(e as Error).message}`,
          );
        }
        return false;
      }
      await sleep(REPORT_RETRY_MS);
      session = await fresh(c, config, opts);
    }
  }
}

/** Why a deploy that was claimed ends without a step having run. */
const nothingRan = (why: string): Ended => ({ outcome: "failed", steps: [], reason: why });

/**
 * Take one deploy through: the approval, the claim, the wait, the steps and the
 * report. True when the worker held it and reported it.
 */
async function one(
  c: Client,
  config: string,
  lanes: Lanes,
  hold: Hold,
  stop: Stop | undefined,
  log: (line: string) => void,
  job: deploys.DeployJob,
  opts: DeployOptions,
): Promise<boolean> {
  const clock = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const trust = loadPolicy(config).trust;
  // A rule not approved here is said once, per rule; nothing runs and nothing is claimed.
  const refusal = notApproved(trust, job.project, job.rule);
  if (refusal !== undefined) {
    const key = `${job.project_id}\0${deployDigest(job.rule)}`;
    if (!lanes.deploySaid.has(key)) {
      lanes.deploySaid.add(key);
      log(`deploy of ${job.project} not run: ${refusal}`);
    }
    return false;
  }
  // An earlier deploy of this pass may have run for long: claim on a new session.
  const session = await fresh(c, config, opts);
  // A drain or a stop may have begun during the login: nothing new is claimed then.
  if (stop?.noNewWork === true) return false;
  const claim = await deploys.claimDeploy(session, job.project, job.id);
  if (!claim.applied) {
    log(
      claim.refused
        ? `deploy of ${job.project} at ${short(job.commit_sha)} refused: ${claim.reason ?? "no reason given"}`
        : `deploy of ${job.project} at ${short(job.commit_sha)} is not waiting any more`,
    );
    return false;
  }
  const rule: deploy.DeployRule = claim.rule ?? job.rule;
  const q = claim.quiet ?? job.quiet;
  let ended: Ended;
  try {
    // The rule that runs is the one the claim answered: it must be the approved one.
    const changed = notApproved(trust, job.project, rule);
    if (changed !== undefined) {
      ended = nothingRan(`Nothing ran. ${changed}`);
    } else {
      log(`deploy of ${job.project} at ${short(job.commit_sha)} waits for a quiet moment`);
      const waited = await waitQuiet(
        lanes,
        hold,
        q,
        stop,
        clock,
        sleep,
        opts.pollMs ?? QUIET_POLL_MS,
      );
      hold.set(false);
      if (waited === "stopped") {
        ended = nothingRan(
          "The worker stopped while the deploy waited for a quiet moment. Nothing ran.",
        );
      } else {
        if (waited === "limit")
          log(
            `deploy of ${job.project}: the wait reached its limit; deploying with Runs still going`,
          );
        const place: StepPlace = { ...placeOf(config, job), ...opts.place };
        // The commands run without the worker's HMU_CONFIG_DIR: the limit history survives them.
        ended = await guardHistory(config, log, () =>
          runSteps(rule, { commit: job.commit_sha, repo: job.repo, project: job.project }, place),
        );
      }
    }
  } catch (e) {
    ended = nothingRan(`The deploy stopped on an error of the worker: ${(e as Error).message}`);
  } finally {
    hold.set(false);
  }
  const u: Unsent = {
    project: job.project,
    id: job.id,
    commit: job.commit_sha,
    body: boundReport(ended),
    said: false,
  };
  return send(c, config, lanes, u, log, opts, sleep);
}

/**
 * The deploys waiting for this machine, one after the other; how many were held
 * and reported. The hold on new Runs is cleared whenever this ends.
 */
export async function runDeploys(
  c: Client,
  config: string,
  stop: Stop | undefined,
  log: (line: string) => void,
  lanes: Lanes,
  opts: DeployOptions = {},
): Promise<number> {
  let n = 0;
  const hold = new Hold(lanes);
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  try {
    // Finished deploys whose report was not accepted earlier: the jobs list no longer shows them.
    for (const u of [...lanes.deployUnsent.values()])
      if (await send(c, config, lanes, u, log, opts, sleep)) n += 1;
    for (const job of await deploys.deployJobs(c)) {
      if (stop?.noNewWork === true) break;
      if (await one(c, config, lanes, hold, stop, log, job, opts)) n += 1;
    }
  } finally {
    hold.set(false);
  }
  return n;
}
