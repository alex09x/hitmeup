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
import { limitsPass } from "./agent-limits-push.ts";
import { type Env, EXIT_AUTH } from "./env.ts";
import { api, type Failure } from "./failure.ts";
import { DRAINED, laneStop, Stop, untilDrain } from "./host-stop.ts";
import { type Limits, limitsBlocked, loadLimits, loadRouting } from "./route-config.ts";
import { addLimits } from "./route-limits.ts";
import { onSaved } from "./route-quota.ts";
import { limitWait } from "./route-wait.ts";
import { stopInstalledKeyAgents } from "./runner-key-recover.ts";
import { maintainSalvage, pendingSalvage } from "./runner-salvage.ts";
import { local, login, machine } from "./worker-auth.ts";
import { active, type Cached, cap, eligible, refresh } from "./worker-catalog.ts";
import { serveChecks } from "./worker-chat.ts";
import { CHAT_CLEANUP_PENDING, hasChatCleanups, recoverChatKeys } from "./worker-chat-key.ts";
import { CI_CHECK_MS, ciRepos, watchCi } from "./worker-ci.ts";
import { admitsNew, recoveryAtClaim } from "./worker-claim-mode.ts";
import { deploysDue, runDeploys } from "./worker-deploy.ts";
import { clearLeftovers, drainRequestOf, snapshotter } from "./worker-drain.ts";
import { type DrainReportOptions, drainReporter } from "./worker-drain-report.ts";
import { clearDry, heldBack, noteDry, positionOf } from "./worker-dry.ts";
import { beginFullWait } from "./worker-full-drain.ts";
import { groupMergesDue, runGroupMerges } from "./worker-group-merge.ts";
import { groupReleasesDue, runGroupReleases } from "./worker-group-release-run.ts";
import { groupReviewsDue, runGroupReviews } from "./worker-group-review-run.ts";
import { groupersDue, runGroupers } from "./worker-grouper-run.ts";
import { address, InstallSlot, journals, pendingLanes } from "./worker-install.ts";
import { serveIntakes } from "./worker-intake.ts";
import { ISSUES_CHECK_MS, issueRepos, pollIssues } from "./worker-issues.ts";
import { deferKeyCleanup } from "./worker-key-retry.ts";
import { shortRole, spawnRoleLane } from "./worker-lane-drain.ts";
import { LaneRuntime } from "./worker-lane-runtime.ts";
import { Lanes } from "./worker-lane-set.ts";
import { Managed, runningOf, SWEEP_EVERY_MS, seated, sweep, Wake } from "./worker-lanes-util.ts";
import { addWaits, limitWaits } from "./worker-limit-wait.ts";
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

/**
 * Whether one more lane that launches a catalog agent fits: under the total, and under the
 * agents' free places. A lane that only keeps the claim of a Run with no agent (a `--full`
 * drain's wait let it go before its agent started) takes no place.
 */
function catalogRoom(
  config: string,
  c: Cached,
  p: Policy,
  limits: Limits,
  lanes: Lanes,
  /** The places the asking lane holds already: 1 once it is among the lanes, 0 before. */
  own = 0,
): boolean {
  const n = lanes.agentPlaces() - own;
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

function activityOf(lanes: Lanes) {
  return [...lanes.runtime.values(), ...lanes.retired].flatMap((lane) => {
    const report = lane.report();
    if (report.why !== undefined || report.idle.length > 0 || report.taken.length > 0)
      return [report];
    lanes.retired.delete(lane);
    return [];
  });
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
  const activity = activityOf(lanes);
  if (activity.length > 0) r.lane_activity = activity;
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
  lanes.lastReport = { ...r };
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
  // runWorker stops waiting for a pass under a drain and may have returned (its role leases
  // gone): after each wait the pass looks, and a drained one launches, leases and writes nothing.
  const gone = () => stop.isDraining;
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
  if (gone()) return 0;
  const [catalog, stale] = await refresh(c, config);
  // No quota probe after a drain (limitsPass below launches them).
  if (gone()) return 0;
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
  // The Codex week, and the Claude week while it is held, beside the lanes (worker-limits-poll.ts);
  // then the agents' limits report, pushed beside them when it changed (agent-limits-push.ts).
  limitsPass(c, config, env.var, catalog, p, lanes, Date.now(), (l) => env.out(`${l}\n`));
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
  if (gone()) return 0;
  let latest: Awaited<ReturnType<typeof directory>>;
  try {
    latest = await directory(c);
  } catch (e) {
    throw api(e);
  }
  if (gone()) return 0;
  const [grants, hints, stamps] = latest;
  // The connection checks the owner asked for, beside the lanes.
  if (!stop.noNewWork && !lanes.busy.has("checks\0")) {
    lanes.spawn("checks\0", undefined, async () => {
      // A drain stops it at its next take and before its next probe.
      const n = await serveChecks(c, config, stop);
      if (n > 0) env.out(`answered ${n} agent connection checks\n`);
    });
  }
  // A new project's intakes the owner asked for, beside them. The drain stops the lane as a
  // stop does: no intake is taken after it, and the one taken is ended and handed back.
  if (!stop.noNewWork && !lanes.busy.has("intakes\0")) {
    lanes.spawn("intakes\0", undefined, async () => {
      const [own, unlink] = laneStop(stop, "stop");
      try {
        const n = await serveIntakes(c, config, env.var, own, (l) => env.out(`${l}\n`));
        if (n > 0) env.out(`answered ${n} new project intakes\n`);
      } finally {
        unlink();
      }
    });
  }
  // The batches of issues that wait for grouping: the grouper agent decides them.
  if (!stop.noNewWork && !lanes.busy.has("groupers\0") && groupersDue(config, Date.now())) {
    lanes.spawn("groupers\0", undefined, async () => {
      const n = await runGroupers(c, config, env.var, stop, (l) => env.out(`${l}\n`));
      if (n > 0) env.out(`grouped ${n} batches of issues\n`);
    });
  }
  // The groups whose whole diff the Queue has read: the reviewer agent judges each.
  if (
    !stop.noNewWork &&
    !lanes.busy.has("group-reviews\0") &&
    groupReviewsDue(config, Date.now())
  ) {
    lanes.spawn("group-reviews\0", undefined, async () => {
      const n = await runGroupReviews(c, config, env.var, stop, (l) => env.out(`${l}\n`));
      if (n > 0) env.out(`reviewed ${n} groups as a whole\n`);
    });
  }
  // The merged groups whose project rules define a release: one release Run each. A drain
  // gives the running agent a bounded grace; the lane is named by the group it holds.
  const releases = "group-releases\0";
  if (!stop.noNewWork && !lanes.busy.has(releases) && groupReleasesDue(config, Date.now())) {
    lanes.spawn(releases, undefined, async () => {
      const n = await runGroupReleases(c, config, env.var, stop, (l) => env.out(`${l}\n`), {
        named: (id) => lanes.name(releases, id),
      });
      if (n > 0) env.out(`released ${n} groups\n`);
    });
  }
  // The group branches the base does not merge into: one merge Run each, its agent chosen as for a build.
  if (!stop.noNewWork && !lanes.busy.has("group-merges\0") && groupMergesDue(config, Date.now())) {
    lanes.spawn("group-merges\0", undefined, async () => {
      const n = await runGroupMerges(c, config, env.var, stop, (l) => env.out(`${l}\n`));
      if (n > 0) env.out(`merged the base into ${n} group branches\n`);
    });
  }
  const chatCleanup = "key-chat-cleanup\0";
  const chatCleanupPending = () => lanes.busy.has(chatCleanup) || hasChatCleanups(config);
  const chatBusy = () =>
    [...lanes.busy.keys()].some((key) => lanes.roles.get(key.split("\0")[0] ?? "") === "chat");
  if (
    !stop.isDraining &&
    !chatBusy() &&
    !lanes.busy.has(chatCleanup) &&
    lanes.keyCleanup.ready(chatCleanup) &&
    hasChatCleanups(config)
  ) {
    lanes.spawn(chatCleanup, undefined, () =>
      lanes.keyCleanup.run(chatCleanup, async () => {
        const clean = await recoverChatKeys(config).catch(() => false);
        if (!clean && deferKeyCleanup(CHAT_CLEANUP_PENDING)) env.out(`${CHAT_CLEANUP_PENDING}\n`);
      }),
    );
  }
  // The deploys the projects' rules made due: each waits for the quiet window, runs and is
  // reported. It is no agent Run and is not counted as one; a drain starts none.
  if (!stop.noNewWork && !lanes.busy.has("deploys\0") && deploysDue(config, Date.now())) {
    lanes.spawn("deploys\0", undefined, async () => {
      const n = await runDeploys(c, config, stop, (l) => env.out(`${l}\n`), lanes);
      if (n > 0) env.out(`ran ${n} deploys\n`);
    });
  }
  // The issues of linked repositories whose intake is on: each is read when its
  // project's poll interval has passed (the interval is read afresh each time).
  if (
    !stop.noNewWork &&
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
    !stop.noNewWork &&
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
    !stop.noNewWork &&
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
      try {
        maintainSalvage(env);
      } catch (e) {
        env.out(`salvage retention: ${(e as Error).message}\n`);
      }
      const gone = await sweep(
        root,
        days,
        undefined,
        sweepEnd(config, jobs, (l) => env.out(l)),
        (run) => pendingSalvage(config, run) !== undefined,
      );
      if (gone.length > 0) env.out(`swept ${gone.length} Run folders older than ${days} days\n`);
    });
  }
  try {
    // A drain that comes while a folder is bound leases no role and writes no installed.json.
    jobs = await installSlots(env, m, p, locks, jobs, undefined, gone);
  } finally {
    // A folder the machine refused is told to the server, so its owner reads why there.
    const refusedNow = locks.refusalsChanged();
    const unavailableNow = locks.unavailableChanged();
    if (!gone() && (refusedNow || unavailableNow)) {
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
  if (gone()) return 0;
  if (blocked !== lanes.said) {
    if (blocked !== undefined) env.out(`nothing taken: ${blocked}\n`);
    lanes.said = blocked;
  }
  const devices = new Map(jobs.map((s) => [address(s), s.role.device_id]));
  for (const [key, runtime] of lanes.runtime) {
    if (devices.get(key.split("\0")[0] ?? "") === runtime.device || lanes.busy.has(key)) continue;
    lanes.runtime.delete(key);
    lanes.retired.add(runtime);
    await runtime.close();
  }
  const runtimeOf = (s: InstallSlot, lane: number): LaneRuntime => {
    const key = `${address(s)}\0${lane}`;
    let runtime = lanes.runtime.get(key);
    if (runtime === undefined) {
      runtime = new LaneRuntime(
        s.role.device_id,
        { project_id: s.grant.project_id, repo: s.grant.repo.name, role: s.role.role, lane },
        () => env.now(),
        (why) => {
          for (const [other, active] of lanes.runtime) {
            if (other !== key && other.startsWith(`${address(s)}\0`) && active.why === why) return;
          }
          env.out(`nothing taken: ${why}\n`);
        },
      );
      lanes.runtime.set(key, runtime);
    }
    return runtime;
  };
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
  // Whether a new line of role `s` would be admitted now, as the lanes below are: asked at a
  // lane's claim (worker-claim-mode.ts), when the lane already holds its own agent place.
  // The gates are read afresh at the claim (a sign-in may take long): the block, the weekly
  // limit, the dry record and the free places as they are then; the ready hint is the pass's.
  const admits = (s: InstallSlot) =>
    admitsNew({
      draining: () => stop.isDraining,
      blocked: () => limitsBlocked(limits, stateDir(config), env.var),
      holdNew: () => lanes.holdNew,
      limitWait: () =>
        managed !== undefined &&
        limitWait(config, managed, p.trust, s.role.role, env.now()) !== undefined,
      catalogued: () => managed !== undefined,
      ready: () => hints.has(s.role.device_id),
      heldBack: () =>
        heldBack(
          lanes,
          address(s),
          positionOf(s.role.device_id, stamps.get(s.role.device_id)),
          env.now(),
        ),
      room: () => managed !== undefined && catalogRoom(config, managed, p, limits, lanes, 1),
    });
  const start = (
    s: InstallSlot,
    lane: number,
    recovering: boolean,
    tool: string | undefined,
    position?: string,
  ) => {
    // The mode is chosen at the lane's claim, not here: a drain's wait may begin as it signs in.
    const mode = () => recoveryAtClaim(recovering, stop, s.role.role, () => admits(s));
    const root = lanes.worktrees === undefined ? undefined : join(lanes.worktrees, s.grant.project);
    const key = `${address(s)}\0${lane}`;
    if (recovering && !lanes.keyCleanup.ready(key)) return;
    // A new lane that finds no work tells the role's record, with the position it started in.
    const empty =
      position === undefined
        ? undefined
        : () => {
            noteDry(lanes, address(s), position, env.now());
            return true;
          };
    // The lane's own Stop: the worker's drain hands over its Run (worker-lane-drain.ts).
    const named = (id: string | undefined) => lanes.name(key, id);
    spawnRoleLane(env, lanes, stop, key, s.role.role, tool, (own, drained) =>
      lanes.keyCleanup.run(key, () =>
        drive(env, s, lane, root, mode, delegated, own, named, empty, drained, runtimeOf(s, lane)),
      ),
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
    spawnRoleLane(env, lanes, stop, `${address(s)}\0${0}`, "queue", undefined, async (own) => {
      try {
        await drivePrune(env, s, root, own, runtimeOf(s, 0));
      } catch (e) {
        env.out(`${address(s)}: Run branch cleaning waits. ${(e as Error).message}\n`);
      }
    });
  };
  // A drain starts no lane at all, not even one that would replay a claim already made.
  const draining = stop.isDraining;
  // During a `--full` drain's wait only the short roles (reviews, the Queue) start lanes,
  // and only while it lasts: looked at as each lane starts, after the awaits above, so a
  // pass that resumes once the last long lane ended (or at the limit) starts none.
  const held = (s: InstallSlot) => stop.isHeld && (!shortRole(s.role.role) || stop.closed);
  // A lane with unsettled work starts in recovery mode (HMU_WORKER_RECOVER_ONLY, `replay_only`);
  // during that wait a short role's lane claims plain only where a new line would be admitted
  // (`admits`), chosen at its claim (worker-claim-mode.ts), else it still only replays.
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
    if (draining || held(s)) continue;
    const pending = pendingLanes(config, s);
    pendings.set(s, pending);
    const idle = idleOf(s);
    if (s.role.role === "queue") {
      queues.push(s);
      if (idle(0) && pending.length > 0) start(s, 0, true, "*");
    } else if (s.role.role === "chat") {
      if (!chatCleanupPending() && idle(0) && pending.length > 0) start(s, 0, true, "*");
    } else {
      for (const k of pending.filter(idle)) start(s, k, true, "*");
    }
  }
  // The same gates for every role that starts a new line, queue and chat included.
  const open = (s: InstallSlot) =>
    !draining && !held(s) && blocked === undefined && !lanes.holdNew && !waits.has(s.role.role);
  for (const s of jobs) {
    const ready = hints.has(s.role.device_id);
    const pending = pendings.get(s) ?? [];
    const idle = idleOf(s);
    const one = () => (idle(0) ? 0 : undefined);
    if (s.role.role === "chat") {
      // Its claims do not check the pause; it answers when it is ready (its message wake).
      if (ready && open(s) && !chatCleanupPending())
        candidates.push({
          next: () => (chatCleanupPending() ? undefined : one()),
          start: (k) => start(s, k, false, "*"),
        });
      continue;
    }
    if (!ready) clearDry(lanes, address(s));
    const position = positionOf(s.role.device_id, stamps.get(s.role.device_id));
    if (s.role.role === "queue") {
      // A Queue with no work (or held back) still prunes, below.
      // A queue line takes a place like any other (tool "*"), so room() counts it.
      if (ready && open(s) && !heldBack(lanes, address(s), position, env.now()))
        candidates.push({ next: one, start: (k) => start(s, k, false, "*", position) });
      continue;
    }
    if (!ready || blocked !== undefined || draining || held(s) || lanes.holdNew) continue;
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
    if (heldBack(lanes, address(s), position, env.now())) continue;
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
  if (!draining && !stop.isHeld) for (const s of queues) if (idleOf(s)(0)) prune(s);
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
          locks.unavailables(),
          missing,
        ),
      })
      .catch((e) => {
        throw api(e);
      });
  }
  if (gone()) return started;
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
  supplied?: Lanes,
  since: Date = new Date(),
  reporting: Partial<DrainReportOptions> = {},
): Promise<void> {
  const lanes = supplied ?? new Lanes();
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
  // What holds a draining worker goes to the server, best effort (worker-drain-report.ts).
  const reporter = drainReporter(m, lanes, { login, ...reporting });
  const snapshot = lanes.changed;
  lanes.changed = () => {
    snapshot();
    reporter.poke();
  };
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
  // every second and before each pass. It sets the Stop's drain, which wakes the
  // wait and makes each lane hand over, preserve or stop what it runs (laneStop).
  // A `--full` one first holds the long lanes and waits (worker-full-drain.ts).
  let fullCheck: (() => void) | undefined;
  const watch = () => {
    if (stop.isDraining) return;
    try {
      const asked = drainRequestOf(env.configDir, since);
      if (asked === undefined) return;
      lanes.request = asked.requested;
      if (asked.full === true) fullCheck ??= beginFullWait(env, stop, lanes);
      else stop.drain();
    } catch {
      // An unreadable request is not a request; the next look tries again.
    }
  };
  // One line when draining starts (with the Runs in flight), one when it ends.
  const noticed = () => {
    watch();
    fullCheck?.();
    if (!stop.isDraining || lanes.draining) return;
    lanes.draining = true;
    reporter.begin();
    env.out(
      `draining: ${lanes.agentLanes()} Runs in flight are handed over, preserved or stopped; nothing more is claimed\n`,
    );
    lanes.changed();
  };
  // Noticed before any lane hears of the drain (their Stops follow this one), so each Run
  // a lane hands over is recorded in the drain.
  const offDrain = stop.onDrain(noticed);
  const endLine = () =>
    `draining ended: ${lanes.runs.length} Runs handed over, preserved or stopped; the worker exits\n`;
  // Under a drain no pass runs: the lanes hand over, preserve or stop their work at once,
  // and the worker exits as soon as they all have; it waits for no agent.
  const drained = async (): Promise<boolean> => {
    if (!stop.isDraining || stop.isSet) return false;
    noticed();
    await Promise.race([lanes.settleAll(), stop.stopped()]);
    if (stop.isSet) return false;
    await reporter.finish();
    for (const f of lanes.failures.splice(0)) env.out(`${f}\n`);
    env.out(endLine());
    return true;
  };
  const timer = setInterval(noticed, 1000);
  timer.unref();
  let reportClient: Client | undefined;
  try {
    if (!stop.isDraining && !stop.isSet) {
      try {
        await stopInstalledKeyAgents(env.configDir, loadLimits(env.configDir, env.var).worktrees);
      } catch {
        // The authenticated scheduler will surface discovery and configuration failures.
      }
    }
    while (!stop.isSet) {
      if (await drained()) return;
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
      reportClient = c;
      if (down) env.out("the server answers again; the worker goes on\n");
      down = false;
      const events = new Wake();
      const began = Date.now();
      try {
        while (!stop.isSet && Date.now() - began < 13 * 60_000) {
          noticed();
          // No pass under a drain: it would claim, replay or start nothing, and a lane it
          // started would be handed over at once.
          if (stop.isDraining) break;
          try {
            // A drain that comes while the pass waits for the server is not held up by it: the
            // pass starts nothing after the drain, and what it still sends is let go.
            const going = pass(env, c, delegated, locks, lanes, stop);
            if ((await untilDrain(going, stop)) === DRAINED) {
              going.catch(() => {});
              break;
            }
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
            if (stop.isDraining && !stop.isSet) await reporter.finish();
            for (const f of lanes.failures.splice(0)) env.out(`${f}\n`);
            if (stop.isDraining && !stop.isSet) env.out(endLine());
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
    offDrain();
    off();
    lanes.changed = () => {};
    await lanes.settleAll();
    const hadActivity = activityOf(lanes).length > 0;
    if (!once || supplied === undefined)
      await Promise.all([...lanes.runtime.values()].map((lane) => lane.close()));
    if (hadActivity && lanes.lastReport !== undefined) {
      const body = { ...lanes.lastReport, lane_activity: activityOf(lanes) };
      await reportClient
        ?.call("PUT", "/v1/worker/report", { body, timeoutMs: 1500 })
        .catch(() => {});
    }
    clearLeftovers(env.configDir);
  }
}
