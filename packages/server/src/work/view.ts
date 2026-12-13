/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Requests, Tickets and their parts as the API returns them (hitmeup-server
// work/view.rs, work/delegation.rs summaries, work/source.rs and the request
// part of work/shape.rs).

import { PENDING_MARK, planShapeOf, work as proto, refusal } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { links } from "@hitmeup/store/src/project/links.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import { queueAttention, queueBlocker, queueProblem } from "@hitmeup/store/src/project/queue.ts";
import { queueGithub } from "@hitmeup/store/src/project/queue-github.ts";
import { shown } from "@hitmeup/store/src/project/remote-names.ts";
import type { LogEntry, Request, Ticket } from "@hitmeup/store/src/project/work.ts";
import { workBlockers } from "@hitmeup/store/src/project/work.ts";
import {
  type Delegation,
  workInbound,
  workOutbound,
  workRefusalIsCurrent,
} from "@hitmeup/store/src/project/work-delegate.ts";
import { INFRASTRUCTURE_NOTE } from "@hitmeup/store/src/project/work-dispatch.ts";
import { workMaxFixRounds, workOpenCriteria } from "@hitmeup/store/src/project/work-fix-rounds.ts";
import { workPlanCall } from "@hitmeup/store/src/project/work-plan-review-end.ts";
import { workReviewRoundsMax } from "@hitmeup/store/src/project/work-review-cap.ts";
import { workCapacityWait } from "@hitmeup/store/src/project/work-run-withdraw.ts";
import { workRunsOf } from "@hitmeup/store/src/project/work-runs.ts";
import type { Blocker } from "@hitmeup/store/src/project/work-sender.ts";
import type { Shape } from "@hitmeup/store/src/project/work-shape.ts";
import type { RunSource } from "@hitmeup/store/src/project/work-sources.ts";
import type { Chat } from "../messaging/chat.ts";
import { rfc3339 } from "../secret.ts";
import { askView, askWait, chainView, originView } from "./ask-view.ts";
import { refusalView } from "./check-view.ts";
import { named } from "./core.ts";
import { leadView } from "./lead-view.ts";
import { conflictUnchecked, nextStep } from "./next-step.ts";

type Json = Record<string, unknown>;

/** JSON text, or null for none; a stored value that does not parse is a failure. */
export const parsed = (v: string | null): unknown => (v === null ? null : JSON.parse(v));

/** The name of principal `id`, as shown here. */
export function name(db: ProjectDb, id: string): string | null {
  const p = principal(db, id);
  return p === null ? null : shown(db, p).name;
}

/** The alias of a delegation's link here, or `peer`. */
export const peer = (db: ProjectDb, d: Delegation) =>
  links(db).find((l) => l.id === d.link_id)?.alias ?? "peer";

/** A delegation as an item shows it. */
export function delegationSummary(db: ProjectDb, d: Delegation): Json {
  const artifact = parsed(d.artifact) as Json | null;
  return {
    id: d.id,
    peer: peer(db, d),
    generation: d.generation,
    state: d.state,
    direction: d.direction,
    mapping: d.mapping,
    expected_base: d.expected_base,
    report: artifact?.report ?? null,
    reason: d.peer_reason,
  };
}

/** Public attribution of a Run for work the caller can read. */
export const sourceShown = (s: RunSource): Json => ({
  id: s.id,
  agent: s.agent,
  machine: s.machine,
  family: s.family,
  provider: s.provider,
  purpose: s.purpose,
  state: s.state,
  head_sha: s.head,
  started_at: s.at > 0 ? rfc3339(s.at) : null,
});

/** A Request's shaping as its page shows it; null when it has none. */
export function shapeView(s: Shape | null): Json | null {
  if (s === null) return null;
  const plan = s.status === "draft" ? parsed(s.plan) : null;
  const width = planShapeOf(plan);
  return {
    status: s.status,
    round: s.round,
    returns: s.returns,
    failed: s.failed,
    why: s.why,
    questions: parsed(s.questions),
    answers: parsed(s.answers),
    plan,
    plan_shape:
      width === null
        ? null
        : {
            starts_at_once: width.startsAtOnce,
            total: width.total,
            longest_chain: width.longestChain,
          },
  };
}

/** Why a Backlog Ticket waits for a person after a Ticket it waits for was cancelled or superseded. */
export function dependencyWait(
  t: Ticket,
  blockers: readonly Blocker[],
  floor: number,
): string | null {
  if (t.state !== "backlog" || t.waits !== "person") return null;
  const b = blockers.find((x) => x.state === "cancelled" || x.state === "superseded");
  if (b === undefined) return null;
  return named(floor, t.chat_id, b)
    ? `Blocker ${b.name} was ${b.state}. A person decides how to proceed.`
    : `Blocked by a Ticket that is not shown to you. It was ${b.state}. A person decides how to proceed.`;
}

/** Why a Ticket in Ready or Review waits for an agent: its newest Run was refused by the machine's routing. */
function refusalWait(db: ProjectDb, t: Ticket): string | null {
  if (t.state !== "ready" && t.state !== "review") return null;
  const r = workRunsOf(db, t.id, 1)[0];
  if (r === undefined || r.state !== "failed" || r.why === null) return null;
  return refusal(r.why) ?? null;
}

/**
 * The title and text of `r` for a reader. Until a person approves a Request
 * of an external author (and for good when one rejects it), only a person
 * reads them: any other reader gets a mark in place of the title and no text.
 */
export function words(
  r: { title: string; text: string; approval: string },
  person: boolean,
): { title: string; text: string } {
  if (person) return { title: r.title, text: r.text };
  if (r.approval === "pending") {
    return { title: PENDING_MARK.slice(0, 1).toUpperCase() + PENDING_MARK.slice(1), text: "" };
  }
  if (r.approval === "rejected") return { title: "External author, rejected", text: "" };
  return { title: r.title, text: r.text };
}

/**
 * A Request; `chat` is its group as the caller sees it. `person` is whether
 * the caller is a person: the words of a Request that waits for approval are
 * withheld from everyone else.
 */
export function requestView(db: ProjectDb, r: Request, chat: Chat, person: boolean): Json {
  const inbound = workInbound(db, r.id);
  const said = words(r, person);
  // The question the reviewer put to a person: shown only while that call is open.
  const call = workPlanCall(db, r.id);
  return {
    id: r.id,
    code: r.code,
    title: said.title,
    text: said.text,
    state: r.state,
    rev: r.rev,
    spec: r.spec,
    spec_rev: r.spec_rev,
    accepted_spec_rev: r.accepted_spec_rev,
    cancel_pending: r.cancel_pending,
    chat: `#${chat.name}`,
    chat_id: r.chat_id,
    thread_id: r.thread_id,
    delegated: r.origin !== null,
    delegation: inbound === null ? null : delegationSummary(db, inbound),
    origin: originView(db, r.id),
    chain: chainView(db, "request", r.id),
    issue_url: r.issue_url,
    issue_number: r.issue_number,
    issue_author: r.issue_author,
    approval: r.approval,
    hold: r.approval === "pending" ? PENDING_MARK : null,
    auto: r.auto,
    card_kind: call === null ? null : "decision",
    plan_question: call === null ? null : call.question,
    priority: r.priority,
    created_by: name(db, r.created_by),
    created_at: rfc3339(r.created_at),
    updated_at: rfc3339(r.updated_at),
  };
}

/** The criteria the last review of `t` found not met while it waits for a person. */
export const openCriteria = (db: ProjectDb, t: Ticket) =>
  workOpenCriteria(db, t).map((c) => ({ id: c.id, reason: c.reason }));

/**
 * A Ticket, with what it waits for, for a caller whose history in the
 * Ticket's group starts after `floor`: a Ticket it waits for that is not
 * there for the caller is counted, not named.
 */
export function ticketView(db: ProjectDb, t: Ticket, floor: number): Json {
  const all = workBlockers(db, t.id);
  const blocked = all
    .filter((b) => named(floor, t.chat_id, b))
    .map((b) => ({ name: b.name, state: b.state }));
  const delegated = workOutbound(db, t.id);
  const currentRefusal =
    t.state === "ready" && delegated?.state === "refused" && workRefusalIsCurrent(db, t);
  let criteria: unknown = [];
  try {
    criteria = JSON.parse(t.criteria);
  } catch {}
  const queue = queueAttention(db, t);
  const github = queueGithub(db, t.id);
  const max = workMaxFixRounds(db);
  return {
    id: t.id,
    name: proto.ticketName(t.code, t.n),
    next_step: nextStep(db, t, queue, max, delegated !== null),
    conflict_unchecked: conflictUnchecked(db, t),
    request: t.code,
    n: t.n,
    title: t.title,
    text: t.text,
    criteria,
    criteria_rev: t.criteria_rev,
    profile: t.profile,
    state: t.state,
    queue,
    queue_problem: queueProblem(db, t.id),
    // The PR, the Ticket's branch and the folder note the Queue reported; absent when none.
    ...(github === null ? {} : { github }),
    // The checks the Queue's own run failed and the files it could not merge; null when none.
    queue_refusal: refusalView(db, t),
    // Why no Queue device may act: the owner, the group and the fix; null when that is not what it waits for.
    queue_blocker: queueBlocker(db, t),
    purpose: t.purpose,
    waits: t.waits,
    wait_reason:
      dependencyWait(t, all, floor) ??
      askWait(db, t.id) ??
      workCapacityWait(db, t) ??
      refusalWait(db, t) ??
      (t.note?.startsWith(INFRASTRUCTURE_NOTE) ? t.note : null),
    ask: askView(db, t.id),
    delegation: delegated === null ? null : delegationSummary(db, delegated),
    current_refusal: currentRefusal,
    note: t.note,
    fix_round: t.fix_round,
    max_fix_rounds: max,
    review_rounds: t.review_rounds,
    max_review_rounds: workReviewRoundsMax(db),
    escalated: t.escalated,
    lead: leadView(db, t.id),
    open_criteria: openCriteria(db, t),
    failed_reviews: t.failed_reviews,
    candidate: t.candidate_id,
    accepted_candidate: t.accepted_candidate_id,
    holder: t.holder === null ? null : name(db, t.holder),
    rev: t.rev,
    blocked_by: blocked,
    blocked_by_hidden: all.length - blocked.length,
    chat_id: t.chat_id,
    thread_id: t.thread_id,
    created_at: rfc3339(t.created_at),
    updated_at: rfc3339(t.updated_at),
  };
}

/** The journal of an item. */
export const logView = (db: ProjectDb, entries: readonly LogEntry[]) =>
  entries.map((e) => ({
    rev: e.rev,
    op: e.op,
    run_id: e.run_id,
    by: name(db, e.actor_id),
    from: e.from_state,
    to: e.to_state,
    note: e.note,
    message_id: e.message_id,
    at: rfc3339(e.created_at),
  }));

/** A state as a person reads it (`ready` → `Ready`). */
export const title = (state: string) =>
  state === "" ? "" : state[0]?.toUpperCase() + state.slice(1);
