/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board as a whole (hitmeup-server routes/work_board.rs):
// - `GET /v1/projects/{p}/board`: every Request the caller may see, each with
//   its Tickets;
// - `GET /v1/projects/{p}/waiting`: what waits for a person now, the one that
//   waits longest first, each with the commands that clear it (they name the
//   project). Empty for an agent: work reaches an agent as a claim.

import { work as proto } from "@hitmeup/proto";
import { PROJECT_PAUSED_WHY, projectPause } from "@hitmeup/store/src/project/pause.ts";
import { queueAttention } from "@hitmeup/store/src/project/queue.ts";
import { requestGroups } from "@hitmeup/store/src/project/request-groups.ts";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import type { Request, Ticket } from "@hitmeup/store/src/project/work.ts";
import { personMayAct, workBlockers, workRequests } from "@hitmeup/store/src/project/work.ts";
import { workCommentsBlocked } from "@hitmeup/store/src/project/work-comments.ts";
import { workInbound, workOutbound } from "@hitmeup/store/src/project/work-delegate.ts";
import { workPeerPart } from "@hitmeup/store/src/project/work-delegate-parts.ts";
import { workDelegationCheck } from "@hitmeup/store/src/project/work-delegate-runner.ts";
import {
  existingPlanners,
  workBoardLandings,
  workBoardShapeRunning,
} from "@hitmeup/store/src/project/work-places.ts";
import { workPlanCall } from "@hitmeup/store/src/project/work-plan-review-end.ts";
import {
  workPlanReviewRoute,
  workRequestRoute,
} from "@hitmeup/store/src/project/work-run-route.ts";
import { workShape } from "@hitmeup/store/src/project/work-shape.ts";
import type { Context } from "hono";
import type { Chat } from "../messaging/chat.ts";
import { checkPost, readFloor } from "../messaging/rights.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { chainView } from "../work/ask-view.ts";
import { baseCiView } from "../work/base-ci.ts";
import * as work from "../work/core.ts";
import { laneActivity } from "../work/lane-activity.ts";
import { limitWaits } from "../work/limit-wait.ts";
import { unavailableRoles } from "../work/role-unavailable.ts";
import { routeView } from "../work/runs-view.ts";
import { dependencyWait, name, openCriteria, peer, requestView, shapeView } from "../work/view.ts";
import { workersDraining } from "../work/worker-draining.ts";
import { inProjectAs } from "./reading.ts";
import { pendingIssueWait } from "./work-board-issue.ts";
import {
  boardView,
  held,
  ofRequest,
  ofTicket,
  shapeWait,
  ticketCard,
  type Waits,
  waits,
} from "./work-board-parts.ts";
import { stopOfRequest, stopOfTicket } from "./work-board-stop.ts";
import { markNoProfile, noProfileWait, profileNames } from "./work-no-profile.ts";

/** A group in merging for longer than this is marked stuck on the board. */
export const GROUP_STUCK_MS = 60 * 60 * 1000;

/** True for a group in merging for more than one hour; false for any other state. */
export const groupStuck = (g: { state: string; merging_since: number | null }, now: number) =>
  g.state === "merging" && g.merging_since !== null && now - g.merging_since > GROUP_STUCK_MS;

/** The command prefix that names the project: its name has no character a shell reads. */
const hmuOf = (ip: InProject) => `hmu -p ${ip.project.name}`;

const mayPost = (ip: InProject, chat: Chat) => {
  try {
    checkPost(ip, chat);
    return true;
  } catch {
    return false;
  }
};

/** Every Request the caller may read, the one changed last first, with its group and its Tickets. */
export function visible(ip: InProject): [Request, Chat, Ticket[]][] {
  return workRequests(ip.db, []).flatMap((found): [Request, Chat, Ticket[]][] => {
    const s = work.seen(ip, found);
    if (s === null) return [];
    const [r, chat] = s;
    return [[r, chat, work.tickets(ip, r, chat)]];
  });
}

/** `GET /v1/projects/{p}/board`. */
export function board(c: Context, st: AppState): Response {
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const all = visible(ip);
  const done = all.flatMap(([, , ts]) => ts.filter((t) => t.state === "done").map((t) => t.id));
  const landings = workBoardLandings(ip.db, done);
  const shaping = all
    .filter(([r]) => r.origin === null && (r.state === "inbox" || r.state === "shaping"))
    .map(([r]): [string, string, number] => [r.id, r.chat_id, r.created_seq]);
  const planners = existingPlanners(ip.db, shaping);
  const limit = limitWaits(st.db, ip, now);
  const profiles = profileNames(ip);
  const requests = all.map(([r, chat, tickets]) => {
    const v = requestView(ip.db, r, chat, work.person(ip));
    v.route = routeView(workRequestRoute(ip.db, r.id));
    const reviewRoute = routeView(workPlanReviewRoute(ip.db, r.id));
    if (reviewRoute !== null) v.plan_review_route = reviewRoute;
    const reviewWait = limit.plan(r);
    if (reviewWait !== null) v.limit_wait = reviewWait;
    if ((r.state === "inbox" || r.state === "shaping") && r.origin === null)
      v.coordinator = planners.has(r.id);
    if (r.state === "shaping") v.shape_running = workBoardShapeRunning(ip.db, r.id, now);
    const floor = readFloor(ip, chat);
    v.tickets = tickets.map((t) => {
      const card = ticketCard(ip, t, floor, now, landings.get(t.id), limit);
      markNoProfile(card, hmuOf(ip), t, profiles);
      return card;
    });
    return v;
  });
  const b = boardView(ip, now, requests);
  const pause = projectPause(ip.db);
  b.pause =
    pause === null
      ? null
      : { ...pause, paused_by_name: name(ip.db, pause.paused_by), why: PROJECT_PAUSED_WHY };
  b.held = held(st.db, ip, now);
  // A role its machine cannot install: work stands, and the board says why.
  b.blockers = [...unavailableRoles(st.db, ip), ...workersDraining(st.db, ip, now)];
  b.lane_activity = laneActivity(st.db, ip, now);
  // The CI state of each base branch the watcher reported: green, or red since a commit with the run.
  b.base_ci = baseCiView(ip);
  // The groups of Requests: only the Requests the caller may see, and no group left empty by that.
  const seen = new Set(all.map(([r]) => r.id));
  b.request_groups = requestGroups(ip.db).flatMap((g) => {
    const items = g.requests.filter((i) => seen.has(i.request_id));
    return items.length === 0
      ? []
      : [
          {
            ...g,
            requests: items,
            stuck: groupStuck(g, now),
            chain: chainView(ip.db, "group", g.id),
          },
        ];
  });
  b.groups_need_approval = projectSettings(ip.db).groups_need_approval;
  b.may_manage_groups = isAdmin(ip.me);
  return c.json(b);
}

/** What a Ticket whose delegated result came back waits for. */
function delegationWait(ip: InProject, chat: Chat, hmu: string, t: Ticket): Waits {
  const n = proto.ticketName(t.code, t.n);
  const run = [`ticket show ${n}`];
  const post = mayPost(ip, chat);
  const back = `delegation return ${n} --if-rev ${t.rev} --note "what to fix"`;
  if (t.state === "ready") {
    if (post) run.push(`ticket move ${n} ready --if-rev ${t.rev}`);
    if (post && isAdmin(ip.me)) run.push(back);
    const why = "The origin checks did not pass. Look at the Runs and retry the check.";
    return waits(hmu, ["ticket", n, t.title], t.updated_at, why, run);
  }
  const check = workDelegationCheck(ip.db, t);
  let why = "The delegated result has no green origin check. A person decides what to do next.";
  if (check !== null) {
    if (post) run.push(`ticket accept ${n} --if-rev ${t.rev}`);
    let reviewed: string;
    if (check.reviewer !== null)
      reviewed = `reviewed here by ${name(ip.db, check.reviewer) ?? "an agent"}`;
    else if (t.failed_reviews > 0) reviewed = "NO review finished here";
    else reviewed = "NO review ran here (no reviewer can take it)";
    why = `Checked here, ${reviewed}. A person at the origin decides on the delegated result.`;
  }
  if (post && isAdmin(ip.me)) run.push(back);
  return waits(hmu, ["ticket", n, t.title], t.updated_at, why, run);
}

/** What one Ticket waits for a person (or the lead) with, if anything. */
function ticketWait(ip: InProject, r: Request, chat: Chat, hmu: string, t: Ticket): Waits | null {
  const n = proto.ticketName(t.code, t.n);
  if (!r.cancel_pending) {
    const stopped = stopOfTicket(ip, hmu, t);
    if (stopped !== null) return stopped;
  }
  const ready = t.state === "ready" || t.state === "review";
  if (ready && workCommentsBlocked(ip.db, t.id)) {
    const why = "A comment was not done. Settle it or return it with feedback.";
    return waits(hmu, ["ticket", n, t.title], t.updated_at, why, [`ticket show ${n}`]);
  }
  const stage = queueAttention(ip.db, t);
  if (t.state === "ready" && personMayAct(t.waits) && workPeerPart(ip.db, t.id) !== null) {
    const run = [`ticket show ${n}`];
    if (mayPost(ip, chat)) run.push(`ticket move ${n} ready --if-rev ${t.rev}`);
    const why = "This plan part is blocked. Look at its Runs, then retry from the same commit.";
    return waits(hmu, ["ticket", n, t.title], t.updated_at, why, run);
  }
  if (
    ready &&
    (personMayAct(t.waits) || t.waits === "no_runner") &&
    workOutbound(ip.db, t.id)?.state === "returned"
  ) {
    return delegationWait(ip, chat, hmu, t);
  }
  if (r.cancel_pending && stage !== "unknown_person" && stage !== "refused_person") return null;
  const dependency =
    t.state === "backlog" && t.waits === "person"
      ? dependencyWait(t, workBlockers(ip.db, t.id), readFloor(ip, chat))
      : null;
  const w = ofTicket(hmu, t, stage, dependency);
  // What the last review found not met, one line each.
  if (w !== null) w.item.open = openCriteria(ip.db, t);
  return w;
}

/** What one Request (and its Tickets) waits for a person with. */
function requestWaits(
  ip: InProject,
  r: Request,
  chat: Chat,
  tickets: Ticket[],
  hmu: string,
): Waits[] {
  const out: Waits[] = [];
  const incoming = workInbound(ip.db, r.id);
  if (incoming !== null && incoming.state === "offered") {
    if (isAdmin(ip.me) && mayPost(ip, chat)) {
      const cmd = `delegation admit ${peer(ip.db, incoming)} ${incoming.id} --generation ${incoming.generation} --if-rev ${r.rev} --profile PROFILE --single`;
      out.push(
        waits(hmu, ["request", r.code, r.title], r.updated_at, "An admin admits the delegation.", [
          cmd,
        ]),
      );
    }
    return out;
  }
  if (incoming?.state === "returned") return out;
  // An issue of an outside author waits for approval; nothing else waits on it yet.
  if (r.approval === "pending") return [pendingIssueWait(ip, hmu, r)];
  // A conversation that stopped at the round limit waits for a decision; nothing else waits on this Request.
  const stopped = stopOfRequest(ip, hmu, r);
  if (stopped !== null) return [stopped];
  const shape = shapeView(workShape(ip.db, r.id));
  const manualSpec = shape?.status === "manual" && (shape.why ?? null) === null && r.spec !== null;
  if (r.state === "shaping" && workCommentsBlocked(ip.db, r.id)) {
    const why = "A comment was not done. Settle it or return it with feedback.";
    out.push(
      waits(hmu, ["request", r.code, r.title], r.updated_at, why, [`request show ${r.code}`]),
    );
  } else {
    // An automatic Request that nobody has shaped yet waits for its Coordinator.
    const unshaped = r.auto && r.state === "shaping" && r.spec_rev === 0 && shape === null;
    let w: ReturnType<typeof ofRequest> = null;
    if (unshaped) w = null;
    else if (r.state !== "shaping" || shape === null || manualSpec) w = ofRequest(hmu, r, tickets);
    else w = shapeWait(hmu, r, shape);
    if (w !== null) {
      // A plan the reviewer sent to a person is a Decision, not an ordinary draft.
      const call = shape?.status === "draft" ? workPlanCall(ip.db, r.id) : null;
      if (call !== null) {
        w.item.card_kind = "decision";
        w.item.plan_question = call.question;
        w.item.why = `The plan reviewer asks you to decide: ${call.question.text}`;
      }
      out.push(w);
    }
  }
  const profiles = profileNames(ip);
  for (const t of tickets) {
    const w = ticketWait(ip, r, chat, hmu, t);
    if (w !== null) out.push(w);
    // After the other reason, so the diagnosis is never hidden; the stored `waits` stays as it is.
    const np = noProfileWait(hmu, t, profiles);
    if (np !== null) out.push(np);
  }
  return out;
}

/** `GET /v1/projects/{p}/waiting`. */
export function waiting(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const all: Waits[] = [];
  if (ip.me.kind === "human") {
    // The project by name in each command: a project's name has no character a shell reads.
    const hmu = hmuOf(ip);
    for (const [r, chat, tickets] of visible(ip))
      all.push(...requestWaits(ip, r, chat, tickets, hmu));
  }
  // What began to wait first is on top, Requests and Tickets together.
  all.sort((a, b) => a.since - b.since);
  return c.json({ items: all.map((w) => w.item) });
}
