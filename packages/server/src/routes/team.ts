/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET /v1/projects/{p}/team` (hitmeup-server routes/team.rs): every seat
// of the project's agents — each role with each Runner device it may run
// on, each Queue device, each chat host or attached session — with what it
// does now and did last, as the caller may see it. Viewer and project
// scoped keys; credential and session ids stay private.

import { work } from "@hitmeup/proto";
import { agentOwner } from "@hitmeup/store/src/project/agents.ts";
import { listPrincipals, principalByAccount } from "@hitmeup/store/src/project/principals.ts";
import { workBoardShapeRunning, workWebDirectory } from "@hitmeup/store/src/project/work-places.ts";
import { workRunRoute } from "@hitmeup/store/src/project/work-run-route.ts";
import { type Runner, workProfiles, workRunners } from "@hitmeup/store/src/project/work-setup.ts";
import {
  type RunSource,
  workQueueForTeam,
  workQueueSeats,
  workRunnerSeen,
  workTeamSources,
} from "@hitmeup/store/src/project/work-sources.ts";
import type { Context } from "hono";
import { type InProject, isAdmin } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { by } from "../work/core.ts";
import { routeView } from "../work/runs-view.ts";
import { sourceShown } from "../work/view.ts";
import { runtimeView, seatKey } from "./agent-runtime.ts";
import { inProject } from "./projects.ts";
import { managed } from "./team-managed.ts";
import { markOwnerSeat, workGroups } from "./team-seat.ts";
import { visible } from "./work-board.ts";
import { profileView } from "./work-setup.ts";

type Json = Record<string, unknown>;

/** `GET /v1/projects/{p}/team`. */
export function get(c: Context, st: AppState): Response {
  const now = stNow(st);
  const ip = inProject(c, st);
  const listing = view(ip, now);
  managed(st.db, ip, now, listing);
  return c.json(listing);
}

function active(ip: InProject, s: RunSource, now: number): boolean {
  if (s.until === null || s.until <= now) return false;
  if (s.kind === "request" && s.state === "running")
    return workBoardShapeRunning(ip.db, s.item, now);
  return s.kind === "ticket" && s.state === "claimed";
}

function locations(ip: InProject): Map<string, Json> {
  const items = new Map<string, Json>();
  for (const [r, , tickets] of visible(ip)) {
    items.set(r.id, { request: r.code, name: r.code });
    for (const t of tickets)
      items.set(t.id, { request: r.code, ticket: t.n, name: work.ticketName(r.code, t.n) });
  }
  return items;
}

function sourceRole(s: RunSource): string {
  if (s.purpose === "shape") return "coordinator";
  if (s.purpose === "review") return "reviewer";
  return "builder";
}

/** A Runner seat's state: its run, else a recent report, else enrolled only. */
function runnerState(working: boolean, reported: boolean): string {
  if (working) return "Working";
  if (reported) return "Recently reported";
  return "Enrolled · no live report";
}

/** A chat seat's state from its live report (none: no live report). */
function chatState(live: boolean, state: unknown): string {
  if (!live) return "No live report";
  if (state === "running") return "Working";
  if (state === "waiting" || state === "idle") return "Free";
  return "Reporting";
}

function runnerSeat(
  ip: InProject,
  r: Runner,
  role: string,
  source: RunSource | null,
  current: RunSource | null,
  items: Map<string, Json>,
  now: number,
  manages: boolean,
): Json {
  const seen = workRunnerSeen(
    ip.db,
    r.agent_id,
    r.device_id,
    role === "coordinator" ? "shape" : "runner",
    now,
  );
  let last: Json | null = null;
  if (source !== null) {
    last = {
      ...sourceShown(source),
      item: items.get(source.item) ?? null,
      route: routeView(workRunRoute(ip.db, source.id)),
    };
  }
  const provider = current !== null ? current.provider : (seen?.provider ?? null);
  // Where a finished Runner reported from is shown only to who manages it.
  let machine: unknown = null;
  if (current !== null) machine = current.machine;
  else if (manages) machine = seen?.machine ?? null;
  return {
    method: "Runner",
    machine,
    family: r.family,
    provider,
    state: runnerState(current !== null, seen !== null),
    current: current === null ? null : (items.get(current.item) ?? null),
    last,
  };
}

function view(ip: InProject, now: number): Json {
  const items = locations(ip);
  const ids = JSON.stringify([...items.keys()]);
  const sources = workTeamSources(ip.db, ids);
  const runners = workRunners(ip.db, null);
  const queues = workQueueSeats(ip.db);
  const seats: Json[] = [];
  const groups = workGroups(ip);
  for (const agent of listPrincipals(ip.db).filter((p) => p.kind === "agent")) {
    const owner = agentOwner(ip.db, agent.id);
    const ownerId =
      owner === null ? null : (principalByAccount(ip.db, owner.owner_account_id)?.id ?? null);
    const manages = ip.me.kind === "human" && (isAdmin(ip.me) || ownerId === ip.me.id);
    const runtime = runtimeView(ip, agent.id, ownerId, now);
    const push = (role: string, seat: Json) => {
      Object.assign(seat, { role, agent: agent.name, agent_id: agent.id });
      if (agent.paused_at !== null) Object.assign(seat, { state: "Paused", current: null });
      seats.push(seat);
    };
    for (const role of ["coordinator", "builder", "reviewer"]) {
      if (!agent.roles.includes(role)) continue;
      let any = false;
      for (const r of runners.filter((x) => x.agent_id === agent.id && x.revoked_at === null)) {
        any = true;
        const matching = sources.filter(
          (s) => s.agent_id === agent.id && s.device === r.device_id && sourceRole(s) === role,
        );
        const source = matching.reduce<RunSource | null>(
          (m, s) => (m === null || s.at > m.at || (s.at === m.at && s.id > m.id) ? s : m),
          null,
        );
        const current = matching.find((s) => active(ip, s, now)) ?? null;
        const seat = runnerSeat(ip, r, role, source, current, items, now, manages);
        seat.key = seatKey(ip, agent.id, role, r.device_id);
        push(role, seat);
      }
      if (!any) {
        push(role, {
          key: seatKey(ip, agent.id, role, "unenrolled"),
          method: "Runner",
          unenrolled: true,
          state: `Has the ${role} role; no Runner enrolled`,
        });
      }
    }
    for (const q of queues.filter((x) => x.agent_id === agent.id)) {
      const seen = workQueueForTeam(ip.db, q.device_id, q.repo, ids);
      const current =
        seen !== null && (seen.phase === "checking" || seen.phase === "landing")
          ? (items.get(seen.ticket_id) ?? null)
          : null;
      const seat: Json = {
        key: seatKey(ip, agent.id, "queue", JSON.stringify([q.device_id, q.repo])),
        method: "Queue",
        repo: q.repo,
        branch: q.branch,
        state: current !== null ? "Working" : "Enrolled",
        current,
        last_item: seen === null ? null : (items.get(seen.ticket_id) ?? null),
      };
      markOwnerSeat(ip, seat, agent.id, groups);
      push("queue", seat);
    }
    const reports = (runtime?.runners ?? []) as Json[];
    const live = reports.length > 0;
    const last = runtime?.last as Json | undefined;
    // The live reports, else the last one kept, else none.
    let shown = reports;
    if (!live) shown = last !== undefined && last !== null ? [last] : [];
    for (const report of shown) {
      const state = chatState(live, report.state);
      push("chat", {
        key: report.seat_key ?? null,
        method: report.mode === "attached" ? "Attach" : "Host",
        state,
        provider: report.provider ?? null,
        machine: report.machine ?? null,
        mode: report.mode ?? null,
        last_report: report.last_run ?? null,
        reported_at: report.reported_at ?? null,
      });
    }
  }
  const places = workWebDirectory(ip.db, ip.project.id, by(ip, now));
  return {
    seats,
    places: places.map((p) => ({ name: p.name, planner: p.coordinator })),
    profiles: workProfiles(ip.db).map(profileView),
  };
}
