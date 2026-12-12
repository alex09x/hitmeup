/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Team listing's machine part (hitmeup-server routes/team_managed.rs):
// each machine that runs this project's roles, once, with how many agents
// work now and its limits; each seat a machine runs is marked so, with the
// recipe's provider and models. Its owner sees all of a machine; anyone
// else only what this project's team uses.

import { reportToWire } from "@hitmeup/proto";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import {
  type WorkerRole,
  workerTeams,
  workLiveRunsOn,
} from "@hitmeup/store/src/project/worker-team.ts";
import type { ServerDb } from "@hitmeup/store/src/server/index.ts";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import type { InProject } from "../projects.ts";
import { seatKey } from "./agent-runtime.ts";
import { markOwnerSeat, workGroups } from "./team-seat.ts";
import { held } from "./work-board-parts.ts";

type Json = Record<string, unknown>;

const ROLES: Record<WorkerRole, [string, string]> = {
  coordinator: ["coordinator", "shape"],
  builder: ["builder", "build"],
  reviewer: ["reviewer", "review"],
  queue: ["queue", "queue"],
  "chat-host": ["chat", "chat"],
};

/** Add the machines and their marks to `listing` (from `view` in team.ts). */
export function managed(server: ServerDb, ip: InProject, now: number, listing: Json): void {
  const machines: [string, Json, string[]][] = [];
  const labels: [string, string, string][] = [];
  const seats = listing.seats as Json[] | undefined;
  if (seats === undefined) return;
  let groups: string[] | undefined;
  for (const a of workerTeams(ip.db, null, null)) {
    const m = worker(server, a.worker_id);
    if (m === null || m.revoked_at !== null || m.account_id !== a.owner_account_id) continue;
    const report = m.report;
    if (report === null) continue;
    const own = ip.me.account_id === m.account_id;
    // How many agents work now and the limits: one line per machine.
    if (report.parallel !== undefined) {
      const devices = a.team.grants.map((g) => g.device_id);
      const known = machines.find(([id]) => id === m.id);
      if (known !== undefined) known[2].push(...devices);
      else
        machines.push([
          m.id,
          {
            name: own ? m.name : null,
            running: own ? (report.running ?? 0) : null,
            max: report.parallel.max,
            tools: report.parallel.tools,
            blocked: report.blocked ?? null,
            limits: ((reportToWire(report) as { limits?: unknown }).limits ?? null) as unknown,
            ...(report.budgets === undefined ? {} : { budgets: report.budgets }),
          },
          devices,
        ]);
      for (const g of a.team.grants) labels.push([m.id, ROLES[g.role][1], g.label]);
    }
    for (const g of a.team.grants) {
      const [role, wire] = ROLES[g.role];
      const recipe = report.recipes.find(
        (r) => r.role === wire && r.recipe === g.label && r.family === g.family,
      );
      if (recipe === undefined) continue;
      const binding =
        role === "queue" ? JSON.stringify([g.device_id, a.team.repo.name]) : g.device_id;
      const key = seatKey(ip, g.agent_id, role, binding);
      let index = seats.findIndex(
        (s) => s.agent_id === g.agent_id && s.role === role && s.key === key,
      );
      if (role === "chat" && index < 0) {
        index = seats.findIndex(
          (s) => s.agent_id === g.agent_id && s.role === role && s.worker_managed !== true,
        );
        const agent = index < 0 ? principal(ip.db, g.agent_id) : null;
        if (agent !== null) {
          index = seats.length;
          seats.push({
            key,
            role: "chat",
            agent: agent.name,
            agent_id: g.agent_id,
            method: "Host",
            state: agent.paused_at !== null ? "Paused" : "Enrolled",
          });
        }
      }
      const seat = seats[index];
      if (seat === undefined) continue;
      seat.worker_managed = true;
      groups ??= workGroups(ip);
      markOwnerSeat(ip, seat, g.agent_id, groups);
      // Live visible Runs win; an older machine's recipe tool is a labelled fallback.
      const hasProvider = seat.provider !== null && typeof seat.provider === "object";
      if (!hasProvider && recipe.tool !== "") {
        seat.provider = { tool: recipe.tool, model: recipe.model };
        seat.provider_source = "worker_recipe";
      }
      if (own) {
        if (seat.machine === undefined || seat.machine === null) seat.machine = m.name;
        if ((seat.current === undefined || seat.current === null) && seat.state !== "Paused") {
          const fresh = m.last_seen_at !== null && now - m.last_seen_at <= 90_000;
          seat.state = fresh ? "Worker connected" : "Worker last reported";
        }
      }
      if (seat.family === undefined || seat.family === null) seat.family = g.family;
      // The models the machine may choose among, with their list prices.
      if (recipe.models.length > 0) seat.models = recipe.models;
    }
  }
  listing.machines = machines.map(([id, line, devices]) => {
    // Others see the limits, and of the machine's recipes only those of this project's team.
    if (line.name === null && Array.isArray(line.limits)) {
      line.limits = (line.limits as Json[]).map((l) => ({
        ...l,
        recipes: ((l.recipes ?? []) as Json[]).filter((r) =>
          labels.some(([mid, role, label]) => mid === id && r.role === role && r.recipe === label),
        ),
      }));
    }
    if (line.running === null)
      Object.assign(line, { running: workLiveRunsOn(ip.db, devices, now), project_only: true });
    return line;
  });
  listing.held = held(server, ip, now);
}
