/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Parts of the board page and the waiting list (hitmeup-server
// routes/work_board/cards.rs, held.rs, decisions.rs and identity.rs).

import { work as proto } from "@hitmeup/proto";
import type { ServerDb } from "@hitmeup/store";
import { CONFLICT_NOTE } from "@hitmeup/store/src/project/queue-group-conflict.ts";
import type { Request, Ticket } from "@hitmeup/store/src/project/work.ts";
import { workBoardQueueBranch, workWebDirectory } from "@hitmeup/store/src/project/work-places.ts";
import { workRunActivity } from "@hitmeup/store/src/project/work-run-activity.ts";
import { workTicketRoute } from "@hitmeup/store/src/project/work-run-route.ts";
import { workRunsOf } from "@hitmeup/store/src/project/work-runs.ts";
import { workSource } from "@hitmeup/store/src/project/work-sources.ts";
import { workerTeams } from "@hitmeup/store/src/project/worker-team.ts";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import type { InProject } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { by } from "../work/core.ts";
import type { Waits as LimitWaits } from "../work/limit-wait.ts";
import { routeView } from "../work/runs-view.ts";
import { name, ticketView } from "../work/view.ts";

type Json = Record<string, unknown>;

/** One thing that waits since `since`: what, why, and what to run. */
export interface Waits {
  since: number;
  item: Json;
}

/** A waiting item; `run` are the commands after `hmu -p PROJECT`. */
export function waits(
  hmu: string,
  what: [string, string, string],
  since: number,
  why: string,
  run: string[],
): Waits {
  const [kind, n, title] = what;
  return {
    since,
    item: { kind, name: n, title, why, do: run.map((c) => `${hmu} ${c}`), since: rfc3339(since) },
  };
}

/** The board as a whole: its Requests, and the groups a person may write to, plan in, or is told of. */
export function boardView(ip: InProject, now: number, requests: Json[]): Json {
  const directory =
    ip.me.kind === "human" ? workWebDirectory(ip.db, ip.project.id, by(ip, now)) : [];
  return {
    requests,
    places: directory.filter((p) => p.writable).map((p) => p.name),
    planner_places: directory.filter((p) => p.coordinator).map((p) => p.name),
    work_group_hints: directory.filter((p) => !p.writable && p.name !== "all").map((p) => p.name),
  };
}

/** A Ticket's card: its view, its route, who works on it now, where it landed. */
export function ticketCard(
  ip: InProject,
  t: Ticket,
  floor: number,
  now: number,
  landing: [string, string] | undefined,
  limit?: LimitWaits,
): Json {
  const card = ticketView(ip.db, t, floor);
  card.route = routeView(workTicketRoute(ip.db, t.id));
  const run =
    t.state === "running" || t.state === "review" ? workRunsOf(ip.db, t.id, 1)[0] : undefined;
  if (run !== undefined && run.state === "claimed" && run.lease_until > now) {
    const a = workRunActivity(ip.db, run.id, 1);
    card.active_run = {
      agent: name(ip.db, run.agent_id),
      family: run.family,
      provider: workSource(ip.db, run.id)?.provider ?? null,
      now: a.entries.at(-1) ?? null,
      activity_source: a.source,
      started_at: run.created_at,
    };
  }
  // Waiting only for a weekly limit: the Ticket stays in its column, the card says on whom.
  if (card.active_run === undefined && limit !== undefined) {
    const w = limit.of(t);
    if (w !== null) card.limit_wait = w;
  }
  if (landing !== undefined) card.landing = { branch: landing[0], head: landing[1] };
  if (t.state === "queue") card.queue_branch = workBoardQueueBranch(ip.db, t.id);
  return card;
}

/** The wire role of the roles a threshold applies to; chat and Queue are never held back. */
const HELD: Record<string, string | undefined> = {
  coordinator: "shape",
  builder: "build",
  reviewer: "review",
};

/**
 * Providers a machine of this project holds back: `[{tool, machine, left,
 * threshold, resets_at}]`, Claude first. `machine` is the name for its owner
 * and null for anyone else; `resets_at` is unix seconds or null.
 */
export function held(server: ServerDb, ip: InProject, now: number): Json[] {
  // Per machine: the (wire role, recipe label) pairs this project uses.
  const used = new Map<string, [string, string][]>();
  for (const a of workerTeams(ip.db, null, null)) {
    const pairs = a.team.grants.flatMap((g): [string, string][] => {
      const role = HELD[g.role];
      return role === undefined ? [] : [[role, g.label]];
    });
    used.set(a.worker_id, [...(used.get(a.worker_id) ?? []), ...pairs]);
  }
  const out: Json[] = [];
  for (const [id, pairs] of used) {
    const machine = worker(server, id);
    if (machine === null || machine.revoked_at !== null) continue;
    const own = ip.me.account_id === machine.account_id;
    for (const l of machine.report?.limits ?? []) {
      if (!l.paused) continue;
      if (l.resets_at !== undefined && l.resets_at * 1000 <= now) continue;
      const serves = l.recipes.some((r) =>
        pairs.some(([role, label]) => role === r.role && label === r.recipe),
      );
      if (!serves) continue;
      out.push({
        tool: l.tool,
        machine: own ? machine.name : null,
        left: l.left ?? null,
        threshold: l.threshold ?? null,
        resets_at: l.resets_at ?? null,
      });
    }
  }
  // Claude first; otherwise the order stays.
  return [...out.filter((v) => v.tool === "claude"), ...out.filter((v) => v.tool !== "claude")];
}

const openTicket = (t: Ticket) =>
  t.state !== "done" && t.state !== "cancelled" && t.state !== "superseded";

/** What Request `r` with its Tickets `ts` waits for a person with. */
export function ofRequest(hmu: string, r: Request, ts: readonly Ticket[]): Waits | null {
  const c = r.code;
  if (r.cancel_pending) return null;
  // The approval of an outside author's issue was the person's decision: it is not asked again.
  if (r.state === "inbox" && r.approval === "approved") return null;
  // An automatic Request waits for its Coordinator, not for a person.
  if (r.state === "inbox" && r.auto) return null;
  let why: string;
  let run: string[];
  if (r.approval === "pending") {
    // Only a person settles it: nobody shapes it before.
    why = "An issue of an external author waits for approval: approve it or reject it.";
    return waits(hmu, ["request", c, r.title], r.updated_at, why, [`request show ${c}`]);
  }
  if (r.state === "inbox")
    [why, run] = ["A new Request: nobody shapes it yet.", [`request move ${c} shaping`]];
  else if (r.state === "shaping" && r.spec_rev === 0)
    [why, run] = ["It has no spec yet.", [`request spec ${c} --file SPEC.md`]];
  else if (r.state === "shaping") {
    // An accept names the revision that was read: one written since is not accepted unseen.
    why = "Its spec waits for you: accept it, or write it again.";
    run = [`request show ${c}`, `request move ${c} building --if-rev ${r.rev}`];
  } else if (r.state === "building" && ts.length === 0) {
    [why, run] = [
      "It has no Tickets: write them, or close it.",
      [`ticket new ${c} TITLE`, `request move ${c} done`],
    ];
  } else if (
    r.state === "building" &&
    !ts.some(openTicket) &&
    ts.every((t) => t.state === "superseded")
  ) {
    // Every Ticket was superseded and none landed: the lead decides, not a person.
    return null;
  } else if (r.state === "building" && !ts.some(openTicket)) {
    // The store's own rule for Done: no Ticket of it is open.
    [why, run] = ["Every Ticket of it has ended: close it.", [`request move ${c} done`]];
  } else return null;
  // Since its own last change, or since its last Ticket ended.
  const since = ts.reduce((m, t) => Math.max(m, t.updated_at), r.updated_at);
  return waits(hmu, ["request", c, r.title], since, why, run);
}

/** What a Request in Shaping waits for, by the state of its shaping. */
export function shapeWait(hmu: string, r: Request, shape: Json): Waits | null {
  const c = r.code;
  let why: string;
  let cmds: string[];
  if (shape.status === "questions") {
    why = "Answer all questions in this round.";
    cmds = [
      `request answer ${c} --round ${JSON.stringify(shape.round ?? null)} --if-rev ${r.rev} --recommended`,
    ];
  } else if (shape.status === "draft") {
    why = "The spec and draft Ticket plan wait for approval.";
    cmds = [
      `request show ${c}`,
      `request move ${c} building --if-rev ${r.rev}`,
      `request return ${c} --if-rev ${r.rev} --note "what to change"`,
    ];
  } else if (shape.status === "manual") {
    why = typeof shape.why === "string" ? shape.why : "Write or accept the spec by hand.";
    cmds = [`request spec ${c} --if-rev ${r.rev} --file SPEC.md`];
  } else return null;
  const w = waits(hmu, ["request", c, r.title], r.updated_at, why, cmds);
  if (shape.status === "questions") w.item.shape = shape;
  return w;
}

/** What Ticket `t` waits for a person (or the lead) with. */
export function ofTicket(
  hmu: string,
  t: Ticket,
  queue: string | null,
  dependency: string | null,
): Waits | null {
  const n = proto.ticketName(t.code, t.n);
  let why: string;
  let run: string[];
  if (t.state === "queue" && queue === "refused_person") {
    why = "The remote refused three updates. Resolve the refusal, then retry this landing.";
    run = [`ticket show ${n}`, `ticket move ${n} queue --if-rev ${t.rev}`];
  } else if (t.state === "queue" && queue === "unknown_person") {
    [why, run] = [
      "Landing, result unknown. Start an enrolled Queue device to resolve it.",
      [`ticket show ${n}`],
    ];
  } else if (t.state === "review" && t.waits === "person") {
    why = "It is in Review: accept it, or return it for a fix.";
    run = [
      `ticket show ${n}`,
      `ticket accept ${n} --if-rev ${t.rev}`,
      `ticket return ${n} --if-rev ${t.rev} --note "what to fix"`,
    ];
  } else if (t.state === "ready" && t.waits === "lead") {
    // Its Runs failed in a row: it waits for the lead; a person may still act as below.
    why =
      "Its Runs ended with no green result several times in a row: it waits for the lead. A person may look why and start it again.";
    run = [`ticket show ${n}`, `ticket move ${n} backlog`, `ticket move ${n} ready`];
  } else if (t.state === "ready" && t.waits === "person") {
    // Its Runs failed in a row: no Runner takes it until a person looked and set it to Ready again.
    why =
      "Its Runs ended with no green result several times in a row: look why, then start it again.";
    run = [`ticket show ${n}`, `ticket move ${n} backlog`, `ticket move ${n} ready`];
  } else if (t.state === "accepted" && t.waits === "lead" && t.note?.startsWith(CONFLICT_NOTE)) {
    why = "It waits for the lead on its group's branch. A person may put it back in the Queue.";
    run = [`ticket show ${n}`, `ticket requeue ${n} --if-rev ${t.rev}`];
  } else if (t.waits === "person") {
    [why, run] = [dependency ?? t.note ?? "It waits for a person.", [`ticket show ${n}`]];
  } else return null;
  return waits(hmu, ["ticket", n, t.title], t.updated_at, why, run);
}
