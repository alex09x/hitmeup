/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's passes (crates/hmu/src/worker_schedule.rs,
// worker_limits_poll.rs and the loop of worker_supervisor.rs): which roles
// get a lane now. Agent Runs (plan, build, review) and chat answers run side
// by side up to the machine's limits; the Queue has a lane of its own; a
// role's unsettled lanes go first. Beside the lanes: the daily sweep, the
// connection checks, the Codex week every five minutes.

import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import { files } from "@hitmeup/client";
import { type Missing, mainCheck } from "@hitmeup/proto";
import { type Env, EXIT_AUTH } from "./env.ts";
import { api, type Failure } from "./failure.ts";
import { Stop } from "./host-stop.ts";
import { type Limits, limitsBlocked, loadLimits, loadRouting } from "./route-config.ts";
import { addLimits } from "./route-limits.ts";
import { onSaved } from "./route-quota.ts";
import { local, login, machine } from "./worker-auth.ts";
import { active, type Cached, cap, eligible, refresh } from "./worker-catalog.ts";
import { serveChecks } from "./worker-chat.ts";
import { CI_CHECK_MS, ciRepos, watchCi } from "./worker-ci.ts";
import { deploysDue, runDeploys } from "./worker-deploy.ts";
import { clearLeftovers, drainRequested, snapshotter } from "./worker-drain.ts";
import { clearDry, heldBack, noteDry, positionOf } from "./worker-dry.ts";
import { groupReleasesDue, runGroupReleases } from "./worker-group-release-run.ts";
import { groupReviewsDue, runGroupReviews } from "./worker-group-review-run.ts";
import { groupersDue, runGroupers } from "./worker-grouper-run.ts";
import { address, InstallSlot, journals, pendingLanes } from "./worker-install.ts";
import { serveIntakes } from "./worker-intake.ts";
import { ISSUES_CHECK_MS, issueRepos, pollIssues } from "./worker-issues.ts";
import { Lanes } from "./worker-lane-set.ts";
import { Managed, runningOf, SWEEP_EVERY_MS, seated, sweep, Wake } from "./worker-lanes-util.ts";
import { addWaits, limitWaits } from "./worker-limit-wait.ts";
import { pollLimits } from "./worker-limits-poll.ts";
import { mainCheckRepos, watchMain } from "./worker-main-check.ts";
import { machineDeps } from "./worker-main-check-env.ts";
import { migrate } from "./worker-migrate-send.ts";
import { missingSettings, sayMissing } from "./worker-missing.ts";
import { loadPolicy, type Policy, report as policyReport } from "./worker-policy.ts";
import { type Candidate, rounds } from "./worker-rounds.ts";
import { sayLost } from "./worker-slot-lost.ts";
import { stateDir } from "./worker-state.ts";
import { directory, drive, drivePrune, eligibleSlots, installSlots } from "./worker-supervisor.ts";
import { sweepEnd } from "./worker-sweep-wire.ts";

export { Lanes };

const UNCATALOGUED =
  "this machine has no agent catalog yet, and its Runs start only agents of it: add one in Settings → Agents, or let the next pass of `hmu worker run` bring the recipes' providers into it";

/** Whether one more lane that launches a catalog agent fits: under the total, and under the agents' free places. */
function catalogRoom(config: string, c: Cached, p: Policy, limits: Limits, lanes: Lanes): boolean {
  const n = lanes.agentLanes();
  if (n >= limits.max) return false;
  let agents: ReturnType<typeof eligible>;
  try {
    agents = eligible(c, p.trust);
  } catch {
    return false;
  }
  let free = 0;
  for (const a of agents) {
    const k = cap(c, a.name);
    if (k === undefined) return true;
    free += Math.max(k - runningOf(config, a.name), 0);
  }
  return Math.max(n - seated(config), 0) < free;
}

/** The machine's report: recipes, agents at work, limits, providers' weeks, the guard. */
function machineReport(
  config: string,
  p: Policy,
  limits: Limits,
  lanes: Lanes,
  blocked: string | undefined,
  c: Cached | undefined,
  refused: { project_id: string; repo: string; why: string }[] = [],
  unavailable: { project_id: string; repo: string; role: string; why: string }[] = [],
  missing: Missing[] = [],
) {
  const r = policyReport(p);
  if (missing.length > 0) r.missing = missing;
  if (refused.length > 0) r.refused = refused;
  if (unavailable.length > 0) r.unavailable = unavailable;
  addLimits(r, config, c, p, Date.now());
  addWaits(r, config, c, p.trust, Date.now());
  const running = lanes.agentLanes();
  r.running = running;
  r.parallel = { max: limits.max, tools: limits.tools };
  if (blocked !== undefined) r.blocked = blocked;
  if (running > 0) r.active = `${running} of ${limits.max} agents working`;
  return r;
}

/** One pass: report, look at the grants, start what may start; how many lanes started. */
export async function pass(
  env: Env,
  c: Client,
  delegated: boolean,
  locks: Managed,
  lanes: Lanes,
  stop: Stop,
): Promise<number> {
  const m = machine(env);
  const config = env.configDir;
  // The recipes, models and routing files, brought into the catalog when they changed.
  try {
    const n = await migrate(c, config, env.var);
    if (n !== undefined)
      env.out(`agent catalog: the ${n} agents of this machine's recipes were brought\n`);
    if (lanes.migrationSaid !== undefined) lanes.migrationSaid = undefined;
  } catch (e) {
    const why = (e as Error).message;
    if (why !== lanes.migrationSaid)
      env.out(`this machine's recipes were not brought into the agent catalog (${why})\n`);
    lanes.migrationSaid = why;
  }
  const [catalog, stale] = await refresh(c, config);
  if (stale !== lanes.catalogSaid) {
    if (stale !== undefined) env.out(`agent catalog not read (${stale}); the kept copy is used\n`);
    lanes.catalogSaid = stale;
  }
  let p: Policy;
  let limits: Limits;
  try {
    p = loadPolicy(config);
    limits = loadLimits(config, env.var);
  } catch (e) {
    throw local((e as Error).message);
  }
  const blocked = limitsBlocked(limits, stateDir(config), env.var);
  let missing: Missing[];
  try {
    missing = missingSettings(loadRouting(config));
  } catch (e) {
    throw local((e as Error).message);
  }
  sayMissing(lanes, (s) => env.out(s), missing);
  // The Codex week, and the Claude week while it is held, beside the lanes (worker-limits-poll.ts).
  pollLimits(config, env.var, catalog, p, lanes, Date.now(), (l) => env.out(`${l}\n`));
  const managed = catalog !== undefined && active(catalog) ? catalog : undefined;
  try {
    await c.call("PUT", "/v1/worker/report", {
      body: machineReport(
        config,
        p,
        limits,
        lanes,
        blocked,
        managed,
        locks.refusals(),
        locks.unavailables(),
        missing,
      ),
    });
  } catch (e) {
    throw api(e);
  }
  let latest: Awaited<ReturnType<typeof directory>>;
  try {
    latest = await directory(c);
  } catch (e) {
    throw api(e);
  }
  const [grants, hints, stamps] = latest;
  // The connection checks the owner asked for, beside the lanes.
  if (!stop.isDraining && !lanes.busy.has("checks\0")) {
    lanes.spawn("checks\0", undefined, async () => {
      const n = await serveChecks(c, config);
      if (n > 0) env.out(`answered ${n} agent connection checks\n`);
    });
  }
  // A new project's intakes the owner asked for, beside them.
  if (!stop.isDraining && !lanes.busy.has("intakes\0")) {
    lanes.spawn("intakes\0", undefined, async () => {
      const n = await serveIntakes(c, config, env.var, stop, (l) => env.out(`${l}\n`));
      if (n > 0) env.out(`answered ${n} new project intakes\n`);
    });
  }
  // The batches of issues that wait for grouping: the grouper agent decides them.
  if (!stop.isDraining && !lanes.busy.has("groupers\0") && groupersDue(config, Date.now())) {
    lanes.spawn("groupers\0", undefined, async () => {
      const n = await runGroupers(c, config, env.var, stop, (l) => env.out(`${l}\n`));
      if (n > 0) env.out(`grouped ${n} batches of issues\n`);
    });
  }
  // The groups whose whole diff the Queue has read: the reviewer agent judges each.
  if (
    !stop.isDraining &&
    !lanes.busy.has("group-reviews\0") &&
    groupReviewsDue(config, Date.now())
  ) {
    lanes.spawn("group-reviews\0", undefined, async () => {
      const n = await runGroupReviews(c, config, env.var, stop, (l) => env.out(`${l}\n`));
      if (n > 0) env.out(`reviewed ${n} groups as a whole\n`);
    });
  }
  // The merged groups whose project rules define a release: one release Run each.
  if (
    !stop.isDraining &&
    !lanes.busy.has("group-releases\0") &&
    groupReleasesDue(config, Date.now())
  ) {
    lanes.spawn("group-releases\0", undefined, async () => {
      const n = await runGroupReleases(c, config, env.var, stop, (l) => env.out(`${l}\n`));
      if (n > 0) env.out(`released ${n} groups\n`);
    });
  }
  // The deploys the projects' rules made due: each waits for the quiet window, runs and is
  // reported. It is no agent Run and is not counted as one; a drain starts none.
  if (!stop.isDraining && !lanes.busy.has("deploys\0") && deploysDue(config, Date.now())) {
    lanes.spawn("deploys\0", undefined, async () => {
      const n = await runDeploys(c, config, stop, (l) => env.out(`${l}\n`), lanes);
      if (n > 0) env.out(`ran ${n} deploys\n`);
    });
  }
  // The issues of linked repositories whose intake is on: each is read when its
  // project's poll interval has passed (the interval is read afresh each time).
  if (
    !stop.isDraining &&
    !lanes.busy.has("issues\0") &&
    (lanes.issuesRead === undefined || Date.now() - lanes.issuesRead >= ISSUES_CHECK_MS)
  ) {
    lanes.issuesRead = Date.now();
    lanes.spawn("issues\0", undefined, async () => {
      const n = await pollIssues(c, config, await issueRepos(c), env.var, (l) => env.out(`${l}\n`));
      if (n > 0) env.out(`handed in ${n} GitHub issues\n`);
    });
  }
  // The CI watcher: the workflow runs of each repository's base branch are read at its
  // project's interval and reported. It is no agent role and starts no Run.
  if (
    !stop.isDraining &&
    !lanes.busy.has("ci-watch\0") &&
    (lanes.ciAt === undefined || Date.now() >= lanes.ciAt)
  ) {
    // Until the lane says better (a failed listing too), look again after the check period.
    lanes.ciAt = Date.now() + CI_CHECK_MS;
    lanes.spawn("ci-watch\0", undefined, async () => {
      const n = await watchCi(
        c,
        config,
        await ciRepos(c),
        env.var,
        (l) => env.out(`${l}\n`),
        Date.now,
        (at) => {
          lanes.ciAt = at;
        },
      );
      if (n > 0) env.out(`reported the CI of ${n} base branches\n`);
    });
  }
  // The stand's main check: a new head of a base branch is checked in a fresh copy
  // (worker-main-check.ts), at the project's least interval. No agent role, no Run.
  if (
    !stop.isDraining &&
    !lanes.busy.has("main-check\0") &&
    (lanes.mainAt === undefined || Date.now() >= lanes.mainAt)
  ) {
    lanes.mainAt = Date.now() + CI_CHECK_MS;
    lanes.spawn("main-check\0", undefined, async () => {
      const n = await watchMain(
        c,
        config,
        await mainCheckRepos(c, (v) => mainCheck.MainCheck.parse(v)),
        machineDeps(config, p, grants),
        (l) => env.out(`${l}\n`),
        Date.now,
        (at) => {
          lanes.mainAt = at;
        },
      );
      if (n > 0) env.out(`reported the main check of ${n} base branches\n`);
    });
  }
  const lostRoles: InstallSlot[] = [];
  let jobs = eligibleSlots(config, p, grants, lostRoles);
  sayLost(lanes.lost, lostRoles, (l) => env.out(l));
  locks.retain(jobs, (a) => [...lanes.busy.keys()].some((k) => k.startsWith(`${a}\0`)));
  lanes.worktrees = limits.worktrees;
  if (
    limits.worktrees !== undefined &&
    !lanes.busy.has("sweep\0") &&
    (lanes.swept === undefined || Date.now() - lanes.swept >= SWEEP_EVERY_MS)
  ) {
    lanes.swept = Date.now();
    const [root, days] = [limits.worktrees, limits.keepDays];
    lanes.spawn("sweep\0", undefined, async () => {
      const gone = await sweep(
        root,
        days,
        undefined,
        sweepEnd(config, jobs, (l) => env.out(l)),
      );
      if (gone.length > 0) env.out(`swept ${gone.length} Run folders older than ${days} days\n`);
    });
  }
  try {
    jobs = await installSlots(env, m, p, locks, jobs);
  } finally {
    // A folder the machine refused is told to the server, so its owner reads why there.
    const refusedNow = locks.refusalsChanged();
    const unavailableNow = locks.unavailableChanged();
    if (refusedNow || unavailableNow) {
      await c
        .call("PUT", "/v1/worker/report", {
          body: machineReport(
            config,
            p,
            limits,
            lanes,
            blocked,
            managed,
            locks.refusals(),
            locks.unavailables(),
            missing,
          ),
        })
        .catch((e) => {
          throw api(e);
        });
    }
  }
  if (blocked !== lanes.said) {
    if (blocked !== undefined) env.out(`nothing taken: ${blocked}\n`);
    lanes.said = blocked;
  }
  // A role whose every agent is under its weekly limit takes no claim: no Run is made to be refused.
  const waits = limitWaits(
    config,
    managed,
    p.trust,
    jobs.map((s) => s.role.role),
    env.now(),
    (l) => env.out(`${l}\n`),
  );
  let started = 0;
  const start = (
    s: InstallSlot,
    lane: number,
    recovering: boolean,
    tool: string | undefined,
    position?: string,
  ) => {
    const root = lanes.worktrees === undefined ? undefined : join(lanes.worktrees, s.grant.project);
    const key = `${address(s)}\0${lane}`;
    // A new lane that finds no work tells the role's record, with the position it started in.
    const empty =
      position === undefined
        ? undefined
        : (why: string | undefined) => {
            noteDry(lanes, address(s), position, env.now(), why);
            return true;
          };
    lanes.spawn(key, tool, () =>
      drive(env, s, lane, root, recovering, delegated, stop, (id) => lanes.name(key, id), empty),
    );
    started += 1;
  };
  // A Queue role with no work still cleans the Run branches of closed Requests: at the
  // worker's start and then each `queue_prune_minutes`; a failure waits for the next time.
  const prune = (s: InstallSlot) => {
    const at = lanes.pruned.get(address(s));
    if (at !== undefined && Date.now() - at < limits.pruneMinutes * 60_000) return;
    lanes.pruned.set(address(s), Date.now());
    const root = lanes.worktrees === undefined ? undefined : join(lanes.worktrees, s.grant.project);
    lanes.spawn(`${address(s)}\0${0}`, undefined, async () => {
      try {
        await drivePrune(env, s, root, stop);
      } catch (e) {
        env.out(`${address(s)}: Run branch cleaning waits. ${(e as Error).message}\n`);
      }
    });
  };
  // A drain takes nothing new; the lanes of unsettled work (recovery) still start.
  const draining = stop.isDraining;
  const say = (l: string) => env.out(`${l}\n`);
  const room = () =>
    !draining && managed !== undefined && catalogRoom(config, managed, p, limits, lanes);
  // Recovery first, for every role: unsettled work takes no new claim and is not limited by
  // the rounds. Then the new lines of all the roles that may start one, round-robin.
  const candidates: Candidate[] = [];
  const queues: InstallSlot[] = [];
  const pendings = new Map<InstallSlot, number[]>();
  const idleOf = (s: InstallSlot) => (k: number) => !lanes.busy.has(`${address(s)}\0${k}`);
  for (const s of jobs) {
    lanes.roles.set(address(s), s.role.role);
    const pending = pendingLanes(config, s);
    pendings.set(s, pending);
    const idle = idleOf(s);
    if (s.role.role === "queue") {
      queues.push(s);
      if (idle(0) && pending.length > 0) start(s, 0, true, "*");
    } else if (s.role.role === "chat") {
      if (idle(0) && pending.length > 0) start(s, 0, true, "*");
    } else {
      for (const k of pending.filter(idle)) start(s, k, true, "*");
    }
  }
  // The same gates for every role that starts a new line, queue and chat included.
  const open = (s: InstallSlot) =>
    !draining && blocked === undefined && !lanes.holdNew && !waits.has(s.role.role);
  for (const s of jobs) {
    const ready = hints.has(s.role.device_id);
    const pending = pendings.get(s) ?? [];
    const idle = idleOf(s);
    const one = () => (idle(0) ? 0 : undefined);
    if (s.role.role === "chat") {
      // Its claims do not check the pause; it answers when it is ready (its message wake).
      if (ready && open(s)) candidates.push({ next: one, start: (k) => start(s, k, false, "*") });
      continue;
    }
    if (!ready) clearDry(lanes, address(s));
    const position = positionOf(s.role.device_id, stamps.get(s.role.device_id));
    if (s.role.role === "queue") {
      // A Queue with no work (or held back) still prunes, below.
      // A queue line takes a place like any other (tool "*"), so room() counts it.
      if (ready && open(s) && !heldBack(lanes, address(s), position, env.now(), say))
        candidates.push({ next: one, start: (k) => start(s, k, false, "*", position) });
      continue;
    }
    if (!ready || blocked !== undefined || draining || lanes.holdNew) continue;
    if (waits.has(s.role.role)) continue;
    const wait = managed === undefined ? `${UNCATALOGUED}; no work is taken` : undefined;
    if (lanes.floors.get(address(s)) !== wait) {
      if (wait !== undefined && ![...lanes.floors.values()].includes(wait))
        env.out(`nothing taken: ${wait}\n`);
      if (wait !== undefined) lanes.floors.set(address(s), wait);
      else lanes.floors.delete(address(s));
    }
    if (wait !== undefined) continue;
    // A role whose last new lane found no work (a paused project's refusal too) takes none
    // while its ready position holds and under 60 s have passed.
    if (heldBack(lanes, address(s), position, env.now(), say)) continue;
    const next = () => {
      let k = 0;
      while (!idle(k) || pending.includes(k)) k++;
      return k;
    };
    candidates.push({ next, start: (k) => start(s, k, false, "*", position) });
  }
  // One line per role per round, in job order, while the worker has room: a lane that
  // finds no work ends at once, and no role takes all the places while another has none.
  rounds(candidates, room);
  // A Queue role that started no lane still cleans the Run branches of closed Requests.
  if (!draining) for (const s of queues) if (idleOf(s)(0)) prune(s);
  if (started > 0) {
    await c
      .call("PUT", "/v1/worker/report", {
        body: machineReport(
          config,
          p,
          limits,
          lanes,
          blocked,
          managed,
          locks.refusals(),
          [],
          missing,
        ),
      })
      .catch((e) => {
        throw api(e);
      });
  }
  // A slot file of an older worker goes once its role has settled.
  const raw = files.loadJson(stateDir(config), "slot.json");
  if (raw !== undefined && !journals(config, InstallSlot.parse(raw)))
    files.remove(stateDir(config), "slot.json");
  return started;
}

const retry = (f: Failure) =>
  f.code !== EXIT_AUTH && (f.errorCode === "client.transport" || f.server?.retryable === true);

const RETRY_MS = 5000;
const UNREACHABLE = `the server is not reachable; the worker is waiting and will try again every ${RETRY_MS / 1000} seconds`;

/** The worker and its Queue run on macOS; `$HMU_WORKER_ANY_OS` lets their tests run elsewhere. */
export const supported = (env: Env) =>
  process.platform === "darwin" || env.var("HMU_WORKER_ANY_OS") !== undefined;

/** `hmu worker run [--once]`: pass after pass, lanes side by side, until stopped. */
export async function runWorker(
  env: Env,
  once: boolean,
  delegated: boolean,
  given?: Stop,
  lanes: Lanes = new Lanes(),
  since: Date = new Date(),
): Promise<void> {
  if (!supported(env)) throw local("This worker is supported on macOS.");
  const stop = given ?? new Stop();
  using _ = given === undefined ? stop : undefined;
  const m = machine(env);
  using locks = new Managed();
  // The snapshot `hmu worker drain` reads: written now, kept current as lanes
  // change, gone with the worker. `since` is the time read just before the
  // worker lock was taken: a request made at or after it is for this worker
  // and stays; the snapshot of an earlier worker and its older requests go.
  clearLeftovers(env.configDir, since);
  lanes.changed = snapshotter(env.configDir, since, lanes, (l) => env.out(l));
  lanes.changed();
  let saved = false;
  // One line per outage, not one per retry; no error detail, so no address or token is printed.
  let down = false;
  const waiting = (f: Failure) => {
    if (f.errorCode !== "client.transport" || down) return;
    down = true;
    env.out(`${UNREACHABLE}\n`);
  };
  const off = onSaved(() => {
    saved = true;
  });
  // The drain request (drain.json, made at or after `since`): looked at about
  // every second and before each pass. It sets the Stop's drain, which wakes the wait.
  const watch = () => {
    if (stop.isDraining) return;
    try {
      if (drainRequested(env.configDir, since)) stop.drain();
    } catch {
      // An unreadable request is not a request; the next look tries again.
    }
  };
  // One line when draining starts (with the Runs still running), one when it ends.
  const noticed = () => {
    watch();
    if (!stop.isDraining || lanes.draining) return;
    lanes.draining = true;
    env.out(`draining: ${lanes.agentLanes()} Runs still running; no new work is taken\n`);
    lanes.changed();
  };
  const drained = async (): Promise<boolean> => {
    if (!stop.isDraining || stop.isSet || !lanes.empty) return false;
    noticed();
    await lanes.settleAll();
    for (const f of lanes.failures.splice(0)) env.out(`${f}\n`);
    env.out("draining ended: no Runs are running; the worker exits\n");
    return true;
  };
  const timer = setInterval(watch, 1000);
  timer.unref();
  try {
    while (!stop.isSet) {
      let session: [Client, string];
      try {
        session = await login(m);
      } catch (e) {
        if (!once && retry(e as Failure)) {
          waiting(e as Failure);
          noticed();
          if (await drained()) return;
          await stop.sleep(env.sleep(RETRY_MS));
          continue;
        }
        throw e;
      }
      const [c, token] = session;
      if (down) env.out("the server answers again; the worker goes on\n");
      down = false;
      const events = new Wake();
      const began = Date.now();
      try {
        while (!stop.isSet && Date.now() - began < 13 * 60_000) {
          noticed();
          try {
            await pass(env, c, delegated, locks, lanes, stop);
          } catch (e) {
            const f = e as Failure;
            if (stop.isSet) break;
            if (f.code === EXIT_AUTH || retry(f)) {
              waiting(f);
              await stop.sleep(env.sleep(RETRY_MS));
              break;
            }
            await lanes.settleAll();
            throw f;
          }
          if (stop.isSet || once) {
            // A drain that arrived during this pass is still announced, then ended.
            noticed();
            await lanes.settleAll();
            for (const f of lanes.failures.splice(0)) env.out(`${f}\n`);
            if (stop.isDraining && !stop.isSet) {
              env.out("draining ended: no Runs are running; the worker exits\n");
            }
            return;
          }
          if (await drained()) return;
          // Wait for a lane to end, new work, or a new week stored; then look again.
          if (lanes.empty) await events.wait(m, token, stop);
          else if (!saved) await Promise.race([lanes.ended(), events.wait(m, token, stop)]);
          saved = false;
          for (const f of lanes.failures.splice(0)) env.out(`${f}\n`);
          await stop.sleep(env.sleep(200));
        }
      } finally {
        events.close();
      }
    }
    await lanes.settleAll();
  } finally {
    clearInterval(timer);
    off();
    lanes.changed = () => {};
    clearLeftovers(env.configDir);
  }
}
