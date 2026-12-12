/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group merge lane of the worker pass (no Rust counterpart): the merge
// jobs of the worker's projects are looked at no more often than every
// GROUP_MERGES_CHECK_MS. For each one this machine's policy allows, the agent
// is chosen as for a build Run (Jev over the catalog, the builder role), the
// job is claimed, the merge Run runs (runner-group-merge.ts) for the role's
// time limit, and its result is reported. A server without the merge routes
// lists nothing, quietly. A stopping or draining worker ends the agent at once
// and reports nothing: the lease ends and the server lists the job again.

import { type Client, ClientError, segment } from "@hitmeup/client";
import {
  GROUP_MERGE_REASON_MAX,
  GroupMergeClaim,
  GroupMergeJob,
  GroupMergeRefused,
  GroupMergeResult,
} from "@hitmeup/proto";
import { z } from "zod";
import type { Stop } from "./host-stop.ts";
import { type Chosen, RefusedError, startedWith } from "./route.ts";
import { chooseRun } from "./route-catalog.ts";
import { Git, type GitIdentity } from "./runner-git.ts";
import { machineIdentity } from "./runner-git-author.ts";
import {
  groupMergeRun,
  type MergeOutcome,
  type MergeRunInput,
  mergeHandoff,
} from "./runner-group-merge.ts";
import { storeOf } from "./runner-store.ts";
import { activeCatalog } from "./worker-catalog.ts";
import { groupLane } from "./worker-group-lane.ts";
import { mergePlace } from "./worker-group-place.ts";
import { localCap } from "./worker-grouper-run.ts";

/** How often the worker looks for groups whose branch waits for a merge Run (ms). */
export const GROUP_MERGES_CHECK_MS = 15_000;

const looked = new Map<string, number>();

/** Whether the group merge lane of worker `config` is due at `now`; it is then counted as looked at. */
export function groupMergesDue(config: string, now: number): boolean {
  const last = looked.get(config);
  if (last !== undefined && now - last < GROUP_MERGES_CHECK_MS) return false;
  looked.set(config, now);
  return true;
}

/**
 * A server that predates the merge routes: nothing to merge. Its router answers either an
 * API `not_found` error or a bare 404 with no error body (the route is not there at all).
 */
const unknownRoute = (e: unknown) =>
  e instanceof ClientError &&
  (e.server?.code === "not_found" ||
    (e.kind === "protocol" &&
      e.detail.startsWith("HTTP 404 ") &&
      e.detail.endsWith("without an error body")));

/** The job is gone or held by another Run: it is left to the server. */
const gone = (e: unknown) => e instanceof ClientError && e.server?.code === "address.not_found";

/** The wanted merges of the worker's projects; undefined when the server has no merge routes. */
export async function mergeJobs(c: Client): Promise<GroupMergeJob[] | undefined> {
  let reply: unknown;
  try {
    reply = await c.call("GET", "/v1/worker/group-merge-jobs");
  } catch (e) {
    if (unknownRoute(e)) return undefined;
    throw e;
  }
  const r = z.object({ items: z.array(GroupMergeJob) }).safeParse(reply);
  if (!r.success) throw new Error("Invalid group merge jobs reply.");
  return r.data.items;
}

const routeOf = (job: GroupMergeJob) =>
  `/v1/worker/projects/${segment(job.project)}/groups/${segment(job.group)}/merge`;

/** Claim the merge of `job`: the claim, or undefined when another Run holds it or it is gone. */
export async function claimMerge(
  c: Client,
  job: GroupMergeJob,
): Promise<GroupMergeClaim | undefined> {
  let reply: unknown;
  try {
    reply = await c.call("POST", `${routeOf(job)}/claim`, { body: { attempt: job.attempt } });
  } catch (e) {
    if (unknownRoute(e) || gone(e)) return undefined;
    throw e;
  }
  // No claim in the reply: another Run holds the job.
  const held = (reply as { claim?: unknown } | null)?.claim;
  if (held === undefined || held === null) return undefined;
  const r = GroupMergeClaim.safeParse(reply);
  if (!r.success) throw new Error("Invalid group merge claim reply.");
  return r.data;
}

/** Report the Run's outcome for `claim`. */
export async function reportMerge(
  c: Client,
  claim: GroupMergeClaim,
  outcome: MergeOutcome,
): Promise<void> {
  const body = GroupMergeResult.parse({ ...outcome, claim: claim.claim, fence: claim.fence });
  await c.call("POST", `${routeOf(claim.job)}/result`, { body });
}

/**
 * Tell the server why `job` is not taken here (a heartbeat the server expires). A server without
 * the route is ignored quietly.
 */
export async function reportNotTaken(c: Client, job: GroupMergeJob, why: string): Promise<void> {
  const reason = why.trim().slice(0, GROUP_MERGE_REASON_MAX) || "not taken here";
  const body = GroupMergeRefused.parse({ attempt: job.attempt, reason });
  try {
    await c.call("POST", `${routeOf(job)}/refused`, { body });
  } catch (e) {
    if (!unknownRoute(e)) throw e;
  }
}

/** What the lane needs besides the server: how it chooses, runs and stops. */
export interface MergeLane {
  /** The worker's configuration folder: the projects' role files and their policy. */
  configDir: string;
  /** The agent of a Run with hand-off `h` (Jev, builder role); throws a RefusedError when none may run. */
  choose: (h: Record<string, unknown>) => Promise<Chosen>;
  /** The git identity the merge commit is made with, for the store `store`. */
  identity?: (store: string) => Promise<GitIdentity>;
  /** The Run itself (runner-group-merge.ts by default). */
  run?: (i: MergeRunInput) => Promise<MergeOutcome>;
  /** Ends the agent that runs (the worker stops or drains). */
  cancel: Promise<string>;
  stopped: () => boolean;
  say?: (line: string) => void;
}

/** Merge the wanted group branches, one at a time; how many results were reported. */
export async function serveGroupMerges(c: Client, o: MergeLane): Promise<number> {
  const say = o.say ?? (() => {});
  const jobs = await mergeJobs(c);
  if (jobs === undefined) return 0;
  let done = 0;
  for (const job of jobs) {
    if (o.stopped()) break;
    try {
      if (await mergeOne(c, o, job, say)) done += 1;
    } catch (e) {
      if (gone(e)) continue;
      throw e;
    }
  }
  return done;
}

/** One job: chosen, claimed, run and reported; whether a result was reported. */
async function mergeOne(
  c: Client,
  o: MergeLane,
  job: GroupMergeJob,
  say: (line: string) => void,
): Promise<boolean> {
  const name = `group merge ${job.project} ${job.group}`;
  // Not taken: said, and reported to the server on each check for as long as it stands.
  const refuse = async (said: string, why: string) => {
    say(said);
    try {
      await reportNotTaken(c, job, why);
    } catch (e) {
      say(`${name}: the reason was not reported: ${(e as Error).message}`);
    }
    return false;
  };
  const place = mergePlace(o.configDir, job);
  if ("why" in place) return refuse(`${name}: not taken here: ${place.why}`, place.why);
  const { cfg } = place;
  // The identity is read before the claim: a machine without one takes no merge.
  let identity: GitIdentity;
  try {
    identity = await (o.identity ?? machineIdentity)(storeOf(cfg, job.repo));
  } catch (e) {
    const why = (e as Error).message;
    return refuse(`${name}: not taken here: ${why}`, why);
  }
  let chosen: Chosen;
  try {
    chosen = await o.choose(mergeHandoff(job, "choose", cfg));
  } catch (e) {
    if (!(e instanceof RefusedError)) throw e;
    return refuse(`${name}: ${e.refused.said}`, e.refused.said);
  }
  try {
    if (o.stopped()) return false;
    const claim = await claimMerge(c, job);
    if (claim === undefined || o.stopped()) return false;
    if (chosen.route !== undefined) say(`${name}: ${startedWith(chosen.route)}`);
    const cap = localCap(o.configDir, job.project);
    const outcome = await (o.run ?? groupMergeRun)({
      claim,
      cfg,
      state: place.state,
      addr: place.addr,
      git: new Git(cfg.git_env, identity),
      chosen,
      ledger: o.configDir,
      ...(cap !== undefined ? { cap } : {}),
      cancel: o.cancel,
    });
    // A stopped worker reports nothing: the lease ends and the job is listed again.
    if (o.stopped()) return false;
    await reportMerge(c, claim, outcome);
    say(
      `${name}: ${outcome.status === "ok" ? `merged as ${outcome.head_sha}` : `failed: ${outcome.reason}`}`,
    );
    return true;
  } finally {
    chosen.release?.();
  }
}

const UNCATALOGUED =
  "this machine has no agent catalog, so no agent is chosen for a group merge Run";

/** The lane in the worker pass: the catalog's agent chosen as for a build, the worker's stop followed. */
export async function runGroupMerges(
  c: Client,
  config: string,
  v: (k: string) => string | undefined,
  stop: Stop | undefined,
  log: (line: string) => void,
): Promise<number> {
  // A drain ends the agent, starts none for the next job, and does not wait for the server.
  const lane = groupLane(stop);
  try {
    const served = serveGroupMerges(c, {
      configDir: config,
      choose: async (h) => {
        const cat = activeCatalog(config);
        if (cat === undefined) throw new RefusedError({ said: UNCATALOGUED, kept: UNCATALOGUED });
        return chooseRun(config, cat, "build", h, v, Date.now(), (l) => log(l.trimEnd()));
      },
      cancel: lane.cancel,
      stopped: lane.stopped,
      say: log,
    });
    return (await lane.until(served)) ?? 0;
  } finally {
    lane.end();
  }
}
