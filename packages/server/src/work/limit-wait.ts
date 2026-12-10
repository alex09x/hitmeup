/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket that waits only for a weekly limit: every machine that serves its
// role in this project reports (PUT /v1/worker/report, `waits`) that all the
// agents it may use are under their threshold, so no Run is made. The card
// says which agents (and providers) it awaits and when the first week resets.
// Nothing is stored: each board read looks at the latest reports, so the note
// clears or changes with the next report or when the reset time passes, and
// the Ticket stays in its column.

import type { LimitWait } from "@hitmeup/proto";
import type { ServerDb } from "@hitmeup/store";
import type { Ticket } from "@hitmeup/store/src/project/work.ts";
import { workRun } from "@hitmeup/store/src/project/work-runs.ts";
import { workerTeams } from "@hitmeup/store/src/project/worker-team.ts";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import type { InProject } from "../projects.ts";
import { buildFamily } from "./handoff.ts";

/** The note on a card. `resets_at` is unix seconds; null: no reset time is known. */
export interface LimitWaitView {
  role: "build" | "review";
  agents: { agent: string; provider: string; resets_at: number | null }[];
  resets_at: number | null;
}

/** The grants' role names, by the wire role of the machine report. */
const ROLES = { builder: "build", reviewer: "review" } as const;

/** What the machines serving this project report, read once per board. */
export interface Waits {
  /** The note for a Ticket, or null when it waits for no limit. */
  of(t: Ticket): LimitWaitView | null;
}

const none: Waits = { of: () => null };

/** Per group and role, the `waits` of each machine that serves it there. */
type Reports = Map<string, LimitWait[][]>;

const slot = (group: string, role: string) => `${group}\0${role}`;

function reports(server: ServerDb, ip: InProject): Reports {
  const out: Reports = new Map();
  const seen = new Set<string>();
  for (const a of workerTeams(ip.db, null, null)) {
    for (const g of a.team.grants) {
      const role = ROLES[g.role as keyof typeof ROLES];
      if (role === undefined) continue;
      const key = `${a.worker_id}\0${a.team.group_id}\0${role}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const m = worker(server, a.worker_id);
      if (m === null || m.revoked_at !== null) continue;
      // A machine that has not reported takes the work as far as anyone knows: no wait.
      const k = slot(a.team.group_id, role);
      out.set(k, [...(out.get(k) ?? []), m.report?.waits ?? []]);
    }
  }
  return out;
}

/** The wait of one machine's report for a role (and the family of the build, for a review). */
function waitOf(
  waits: LimitWait[],
  role: string,
  family: string | null,
  now: number,
): LimitWait | undefined {
  return waits.find(
    (w) =>
      w.role === role &&
      (w.family === undefined || w.family === family) &&
      // The first week has reset: an agent may take the work again.
      !(w.resets_at !== undefined && w.resets_at * 1000 <= now),
  );
}

function merged(role: "build" | "review", ws: LimitWait[]): LimitWaitView {
  const agents = new Map<string, LimitWaitView["agents"][number]>();
  for (const w of ws)
    for (const a of w.agents) {
      const k = `${a.agent}\0${a.provider}`;
      if (!agents.has(k)) agents.set(k, { ...a, resets_at: a.resets_at ?? null });
    }
  const known = ws.flatMap((w) => (w.resets_at === undefined ? [] : [w.resets_at]));
  return {
    role,
    agents: [...agents.values()].sort((x, y) => x.agent.localeCompare(y.agent)),
    resets_at: known.length === 0 ? null : Math.min(...known),
  };
}

/**
 * Read the latest machine reports for the board. A Ticket waits for a limit
 * only when it is unclaimed (Ready, or Review with no Run on it), no person
 * holds it, and every machine serving the role in the Ticket's own group
 * reports a wait for it. Machines of other groups are not looked at.
 */
export function limitWaits(server: ServerDb, ip: InProject, now: number): Waits {
  const all = reports(server, ip);
  if (all.size === 0) return none;
  return {
    of(t) {
      if (t.waits === "person" || t.waits === "lead") return null;
      let role: "build" | "review";
      let family: string | null = null;
      if (t.state === "ready") role = "build";
      else if (t.state === "review") {
        role = "review";
        const b = t.candidate_id === null ? null : workRun(ip.db, t.candidate_id);
        const f = b === null ? null : buildFamily(ip, b);
        family = f === null ? null : f.trim().toLowerCase();
      } else return null;
      const rs = all.get(slot(t.chat_id, role));
      if (rs === undefined || rs.length === 0) return null;
      const ws: LimitWait[] = [];
      for (const r of rs) {
        const w = waitOf(r, role, family, now);
        if (w === undefined) return null;
        ws.push(w);
      }
      return merged(role, ws);
    },
  };
}
