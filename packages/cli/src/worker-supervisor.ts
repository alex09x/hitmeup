/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One lock, many lanes (crates/hmu/src/worker_supervisor.rs): the worker
// reads its grants, installs the roles it may run, and drives each role's
// Runner (or host) in a lane of its own, scoped to the role's key, policy
// and state, with the machine's chooser of agents.

import { type Client, files } from "@hitmeup/client";
import { switchOff } from "./agent-budget.ts";
import type { Env } from "./env.ts";
import type { Failure } from "./failure.ts";
import { serveHost } from "./host.ts";
import type { Stop } from "./host-stop.ts";
import { serveQueue } from "./queue.ts";
import type { Chosen, Router } from "./route.ts";
import { catalogBlocked, chooseRun } from "./route-catalog.ts";
import { after } from "./route-limits.ts";
import { reviewRouting } from "./route-review.ts";
import { claimHeld } from "./route-wait.ts";
import { serveRunner } from "./runner.ts";
import { local } from "./worker-auth.ts";
import { activeCatalog, agentOf, still } from "./worker-catalog.ts";
import { chatRun } from "./worker-chat.ts";
import { withRecovery } from "./worker-claim-mode.ts";
import { BindingRefused, bindFolder, oneLine } from "./worker-folder.ts";
import {
  address,
  type Grant,
  Grant as GrantShape,
  eligible as grantEligible,
  holds,
  type InstallSlot,
  installedSlots,
  install as installRole,
  journals,
  policyPath,
  roleState,
  InstallSlot as SlotShape,
  WAITING,
} from "./worker-install.ts";
import { type Drained, inLane } from "./worker-lanes.ts";
import type { Managed } from "./worker-lanes-util.ts";
import { loadPolicy, type Policy } from "./worker-policy.ts";
import { within } from "./worker-scope.ts";
import { roleKey, sameSlot, sameWork } from "./worker-slot-compare.ts";
import { agentReference, type Machine, persist, stateDir } from "./worker-state.ts";

const UNCATALOGUED =
  "this machine has no agent catalog yet, and its Runs start only agents of it: add one in Settings → Agents, or let the next pass of `hmu worker run` bring the recipes' providers into it";

/** The grants of this machine, the devices the server says have work ready, and each one's team wake stamp. */
export async function directory(c: Client): Promise<[Grant[], Set<string>, Map<string, string>]> {
  const v = (await c.call("GET", "/v1/worker/grants")) as { items?: unknown };
  if (!Array.isArray(v?.items)) throw local("Worker grant reply has no items.");
  const grants: Grant[] = [];
  const ready = new Set<string>();
  const stamps = new Map<string, string>();
  for (const item of v.items) {
    const g = GrantShape.safeParse(item);
    if (!g.success) throw local("Invalid worker grant reply.");
    const raw = item as {
      roles?: { ready?: unknown; device_id?: unknown }[];
      wake_stamp?: unknown;
    };
    for (const r of raw.roles ?? []) {
      if (r.ready === false || typeof r.device_id !== "string") continue;
      ready.add(r.device_id);
      stamps.set(r.device_id, typeof raw.wake_stamp === "string" ? raw.wake_stamp : "");
    }
    grants.push(g.data);
  }
  return [grants, ready, stamps];
}

/** One entry for each role: the last in file order. */
function latestOfRoles(all: InstallSlot[]): InstallSlot[] {
  const last = new Map<string, InstallSlot>();
  for (const s of all) last.set(roleKey(s), s);
  return all.filter((s) => last.get(roleKey(s)) === s);
}

/** The roles the grants offer and the policy allows; a role with unsettled work is never forgotten. */
export function eligibleSlots(
  config: string,
  p: Policy,
  latest: Grant[],
  lost: InstallSlot[] = [],
): InstallSlot[] {
  let jobs: InstallSlot[] = [];
  for (const g of latest) {
    for (const r of g.roles) {
      try {
        grantEligible(p, g, r);
        jobs.push({ grant: g, role: r });
      } catch {
        // Not this machine's to run.
      }
    }
  }
  const raw = files.loadJson(stateDir(config), "slot.json");
  const activeSlot = raw === undefined ? undefined : SlotShape.parse(raw);
  const installed = latestOfRoles(installedSlots(config));
  for (const old of [...installed, ...(activeSlot ? [activeSlot] : [])]) {
    const replaced = jobs.some(
      (s) => s.grant.project_id === old.grant.project_id && s.role.role === old.role.role,
    );
    const pending = journals(config, old);
    // A Coordinator the owner moved to another template is not lost: its job stays, and its
    // install holds it until this work ends, so the owner reads what the role waits for.
    if (pending && installed.includes(old) && jobs.some((s) => holds(config, old, s))) continue;
    if (
      ((activeSlot !== undefined && sameSlot(activeSlot, old)) || pending) &&
      !jobs.some((s) => (pending ? sameWork : sameSlot)(s, old)) &&
      (pending || !replaced)
    ) {
      // The role takes no new work; the others run (said by the caller).
      lost.push(old);
    }
  }
  // A replacement with another agent or device is the same role of the project: it waits too.
  const gone = new Set(lost.map((s) => `${s.grant.project_id}\0${s.role.role}`));
  jobs = jobs.filter((s) => !gone.has(`${s.grant.project_id}\0${s.role.role}`));
  return jobs;
}

/**
 * Lock and install each role; one that cannot be is said once and left out.
 * Once `halted` holds after a folder's binding (the worker drains and may have
 * let its leases go), no role is leased, nothing is written and none is given.
 */
export async function installSlots(
  env: Env,
  m: Machine,
  p: Policy,
  locks: Managed,
  jobs: InstallSlot[],
  signal?: AbortSignal,
  halted: () => boolean = () => false,
): Promise<InstallSlot[]> {
  let installed = installedSlots(env.configDir);
  const ready: InstallSlot[] = [];
  let failure: Failure | undefined;
  // The roles of one grant share a folder: bound once, or refused once.
  const folders = new Map<string, Promise<void>>();
  for (const s of jobs) {
    try {
      const key = `${s.grant.project_id}\0${s.grant.repo.name}`;
      if (!folders.has(key)) folders.set(key, bindFolder(s.grant.repo, signal, env.configDir));
      try {
        await folders.get(key);
      } catch (e) {
        if (halted()) return [];
        if (e instanceof BindingRefused) locks.refuse(s, oneLine(e.message));
        throw e;
      }
      if (halted()) return [];
      locks.refuse(s, undefined);
      locks.acquire(env.configDir, s);
      installRole(env.configDir, m, p, s);
    } catch (e) {
      const why = (e as Error).message;
      // A Coordinator that waits for its own unfinished work keeps its lease (a lane of it may
      // still run), and its wait ends by itself: it is no failure of the pass.
      const waits = why === WAITING;
      if (!waits) locks.release(s);
      locks.unavail(s, why);
      if (locks.status(address(s), why)) env.out(`${address(s)} unavailable: ${why}\n`);
      if (!waits) failure = local(why);
      continue;
    }
    locks.unavail(s, undefined);
    if (locks.status(address(s), undefined)) env.out(`${address(s)} available.\n`);
    // The role's earlier entries go once its new grant is installed.
    installed = [...installed.filter((old) => roleKey(old) !== roleKey(s)), s];
    ready.push(s);
  }
  if (ready.length === 0 && failure !== undefined) throw failure;
  persist(env.configDir, "installed.json", JSON.stringify(installed));
  return ready;
}

/** The chooser of a role's Runs: the machine's catalog through Jev. */
function router(env: Env, s: InstallSlot): Router {
  return {
    async choose(h, now): Promise<Chosen> {
      const c = activeCatalog(env.configDir);
      if (c === undefined)
        throw new (await import("./route.ts")).RefusedError({
          said: UNCATALOGUED,
          kept: UNCATALOGUED,
        });
      const chosen = await chooseRun(
        env.configDir,
        c,
        s.role.role,
        h,
        env.var,
        now,
        env.out,
        s.grant.project,
      );
      const name = chosen.agent;
      return name === undefined
        ? chosen
        : {
            ...chosen,
            still: (argv: string[]) => still(env.configDir, name, argv, chosen.route?.model),
            after: (argv: string[]) => after(env.configDir, argv, undefined, env.var),
            ...(agentOf(c, name)?.api_key === undefined
              ? {}
              : {
                  off: (reason: string) => switchOff(env.configDir, name, reason, env.now()),
                }),
          };
    },
    async blocked(now) {
      const c = activeCatalog(env.configDir);
      return c === undefined
        ? `${UNCATALOGUED}; no work is taken`
        : catalogBlocked(env.configDir, c, now, s.role.role);
    },
    reviewRouting(now) {
      const c = activeCatalog(env.configDir);
      if (c === undefined || s.role.role !== "review") return undefined;
      return reviewRouting(env.configDir, c, loadPolicy(env.configDir).trust, now);
    },
    held(now) {
      const c = activeCatalog(env.configDir);
      if (c === undefined || s.role.role !== "review") return {};
      return claimHeld(env.configDir, c, loadPolicy(env.configDir).trust, now);
    },
  };
}

/** The scope of role `s` for a lane: its slot (key, policy, state, chooser) and the env the lane runs with. */
function laneOf(env: Env, s: InstallSlot, recovery: boolean | (() => boolean)) {
  const key = agentReference(env.configDir, s.grant.project, s.role.agent);
  if (key === undefined) throw local("Missing worker binding.");
  if (key.device_id !== s.role.device_id || key.agent_id !== s.role.agent_id)
    throw local("Worker scope no longer matches its binding.");
  // A local-only signal lets the driver reconcile without claiming fresh work; read at each use,
  // so it is the mode of the claim boundary (worker-claim-mode.ts).
  const lenv = withRecovery(env, recovery);
  const slot = {
    agentId: s.role.agent_id,
    policy: policyPath(env.configDir, s),
    state: roleState(env.configDir, s),
    key,
    router: router(lenv, s),
    chat: (cfg: Parameters<typeof chatRun>[1], prompt: string, cancel: Promise<string>) =>
      chatRun(env.configDir, cfg, prompt, cancel, env.var),
  };
  return { lenv, slot };
}

/** Drive one lane of role `s`: its Runner (or host) once, in the role's scope. */
export async function drive(
  env: Env,
  s: InstallSlot,
  lane: number,
  root: string | undefined,
  recovery: boolean | (() => boolean),
  delegated: boolean,
  stop: Stop,
  named?: (id: string | undefined) => void,
  empty?: (why: string | undefined) => boolean,
  drained?: (outcome: Drained, id: string) => void,
  runtime?: import("./worker-lane-runtime.ts").LaneRuntime,
): Promise<void> {
  const addr = address(s);
  const { lenv, slot } = laneOf(env, s, recovery);
  const run = (): Promise<void> => {
    switch (s.role.role) {
      case "chat":
        return serveHost(lenv, addr, true, stop);
      case "queue":
        return serveQueue(lenv, addr, true, stop);
      case "shape":
        return serveRunner(lenv, addr, true, true, delegated, stop);
      case "review":
        // A reviewer also takes the plan reviews of Requests.
        return serveRunner(lenv, addr, true, false, delegated, stop, true);
      default:
        return serveRunner(lenv, addr, true, false, delegated, stop);
    }
  };
  await within(slot, () =>
    inLane(
      {
        lane,
        ...(runtime === undefined ? {} : { runtime }),
        ...(root === undefined ? {} : { root }),
        ...(named === undefined ? {} : { named }),
        ...(empty === undefined ? {} : { empty }),
        ...(drained === undefined ? {} : { drained }),
      },
      run,
    ),
  );
}

/** The prune-only pass of a Queue role: the Run branches of closed Requests, with no queue entry taken. */
export async function drivePrune(
  env: Env,
  s: InstallSlot,
  root: string | undefined,
  stop: Stop,
  runtime?: import("./worker-lane-runtime.ts").LaneRuntime,
): Promise<void> {
  const { lenv, slot } = laneOf(env, s, false);
  await within(slot, () =>
    inLane(
      {
        lane: 0,
        ...(runtime === undefined ? {} : { runtime }),
        ...(root === undefined ? {} : { root }),
      },
      () => serveQueue(lenv, address(s), true, stop, true),
    ),
  );
}

export { journals };
