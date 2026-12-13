/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The hand-off a Runner works from, and a Run read by its id
// (hitmeup-server work/runs.rs).

import { review } from "@hitmeup/proto";
import { links } from "@hitmeup/store/src/project/links.ts";
import { returnedFromDone } from "@hitmeup/store/src/project/request-groups-fix.ts";
import { madeGroupBranch } from "@hitmeup/store/src/project/request-groups-order.ts";
import { previousReview } from "@hitmeup/store/src/project/review-context.ts";
import { landedCandidate } from "@hitmeup/store/src/project/review-landed.ts";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import type { Request, Ticket } from "@hitmeup/store/src/project/work.ts";
import { workRequest, workTicketById } from "@hitmeup/store/src/project/work.ts";
import { workCommentHandoff } from "@hitmeup/store/src/project/work-comments.ts";
import { workReviewReadyAt } from "@hitmeup/store/src/project/work-dispatch.ts";
import {
  workPersonReturns,
  workReviewVerdicts,
} from "@hitmeup/store/src/project/work-escalation.ts";
import { workGitAuthor } from "@hitmeup/store/src/project/work-git-authors.ts";
import { workReviewFeedback } from "@hitmeup/store/src/project/work-review.ts";
import {
  workPreviousResult,
  workRunBefore,
} from "@hitmeup/store/src/project/work-run-assignment.ts";
import { workRunRoute, workTicketBuildRoute } from "@hitmeup/store/src/project/work-run-route.ts";
import { type Run, workRun, workRunsOf } from "@hitmeup/store/src/project/work-runs.ts";
import { workProfile } from "@hitmeup/store/src/project/work-setup.ts";
import { workSource } from "@hitmeup/store/src/project/work-sources.ts";
import type { InProject } from "../projects.ts";
import { profileView } from "../routes/work-setup.ts";
import { rfc3339 } from "../secret.ts";
import { askOfRequest, askOfTicket } from "./ask-handoff.ts";
import { runData } from "./delegation.ts";
import { earlierAcceptance } from "./earlier-acceptance.ts";
import { resubmitted } from "./resubmitted.ts";
import { rulesBlock } from "./rules.ts";
import { roleOf, runLimit } from "./run-limit.ts";
import { conflicted, evidence, LEASE_MS, owedEvidence, resultRef } from "./runs-core.ts";
import { checkScope, failedChecks, reviewChecks, runWithProvider } from "./runs-view.ts";
import { ticketView, words } from "./view.ts";

type Json = Record<string, unknown>;

/** A Run as the API shows it. */
export function run(ip: InProject, r: Run): Json {
  return runWithProvider(ip, r, workSource(ip.db, r.id)?.provider ?? null);
}

/**
 * The earlier result a fix starts from; a build starts from it only when it is
 * the result of the Run right before it and that result failed its checks.
 */
export function previous(ip: InProject, t: Ticket, r: Run): Run | null {
  if (r.purpose === "build") {
    const before = workRunBefore(ip.db, r);
    if (before === null || failedChecks(before) === null) return null;
    return workPreviousResult(ip.db, r)?.id === before.id ? before : null;
  }
  if (r.purpose !== "fix") return null;
  if (t.fix_source_id !== null) {
    const b = workRun(ip.db, t.fix_source_id);
    if (b !== null && b.repo_url === r.repo_url && b.repo === r.repo && b.base === r.base) return b;
  }
  return workPreviousResult(ip.db, r);
}

/** The family of the agent the build `b` ran on, as its route says; the runner's registered family otherwise. */
export function buildFamily(ip: InProject, b: Run): string | null {
  let family = b.family;
  const route = workRunRoute(ip.db, b.id);
  if (route !== null) {
    try {
      const f = (JSON.parse(route) as { family?: unknown }).family;
      if (typeof f === "string") family = f;
    } catch {
      // keep the registered family
    }
  }
  return family;
}

/** The actual model of the candidate, when the builder reported it. */
export function buildReviewOrigin(ip: InProject, b: Run, ready_at: number) {
  const saved = workRunRoute(ip.db, b.id);
  let model: string | null = null;
  if (saved !== null) {
    try {
      const route = JSON.parse(saved) as { model?: unknown };
      if (typeof route?.model === "string") model = route.model;
    } catch {
      // An older or unreadable route leaves the source's model in place.
    }
  }
  return {
    family: buildFamily(ip, b),
    model: model ?? workSource(ip.db, b.id)?.provider?.model ?? null,
    ready_at,
    require_family: true,
  };
}

/** Keep the fallback clock stable across claims of older Tickets without a dispatch row. */
export function reviewReadyAt(ip: InProject, b: Run, rev: number): number {
  return workReviewReadyAt(ip.db, b.ticket_id, rev) ?? b.ended_at ?? b.created_at;
}

/**
 * What an escalated fix is told: a stronger agent is asked for (the route
 * chooser takes the most capable model and the highest effort, a model other
 * than the one that failed when it can), the route of the build that failed
 * review, and every earlier review comment of the Ticket.
 */
function escalation(ip: InProject, t: Ticket): Json {
  let from: unknown = null;
  // No kept candidate (an edit cleared it): the newest build route of the Ticket stands in.
  const route =
    (t.fix_source_id === null ? null : workRunRoute(ip.db, t.fix_source_id)) ??
    workTicketBuildRoute(ip.db, t.id);
  if (route !== null) {
    try {
      from = JSON.parse(route);
    } catch {
      from = null;
    }
  }
  return {
    stronger: true,
    from,
    reviews: workReviewVerdicts(ip.db, t.id),
    returns: workPersonReturns(ip.db, t.id),
  };
}

/** The Request in a hand-off: an agent reads it, so a Request that waits for approval has no words. */
const requestBrief = (r: Request) => ({ code: r.code, ...words(r, false), spec: r.spec });

/** What the Runner of `r` works from: the Ticket and its Request as they are, the repository and the profile. */
export function handoff(ip: InProject, r: Run, now: number): Json {
  const gone = () => new Error("a claimed run without its ticket, request or profile");
  const t = workTicketById(ip.db, r.ticket_id);
  const req = t === null ? null : workRequest(ip.db, t.request_id);
  const profile = workProfile(ip.db, r.profile, r.profile_rev);
  if (t === null || req === null || profile === null) throw gone();
  // A fix starts from the newest result of this Ticket, when one was kept.
  const build = t.candidate_id === null ? null : workRun(ip.db, t.candidate_id);
  const prev = previous(ip, t, r);
  const ticket = ticketView(ip.db, t, 0);
  let candidate: Json | null = null;
  // A review is told the scope the candidate's checks ran in, not the setting as it is now.
  const effective = projectSettings(ip.db);
  let testScope: string | undefined = effective.ticket_test_scope;
  const delegation = runData(ip.db, req, t);
  // A delegated part keeps the repository base.
  const groupBranch =
    delegation !== null && "part" in delegation ? null : madeGroupBranch(ip.db, req.id);
  let review_ready_at: number | undefined;
  if (r.purpose === "review") {
    const b = build !== null && build.id === r.candidate_id ? build : null;
    if (b === null) throw gone();
    const diffs = evidence(b);
    if (conflicted(diffs)) {
      (ticket.criteria as unknown[]).push({
        id: review.PRESERVE_BASE_ID,
        text: review.PRESERVE_BASE_TEXT,
        conflicts: diffs,
      });
    }
    review_ready_at = reviewReadyAt(ip, b, r.ticket_rev - 1);
    const { family, model } = buildReviewOrigin(ip, b, review_ready_at);
    const prior = previousReview(ip.db, r);
    // Sent back from Done and returned unchanged: the candidate already lies in the group branch.
    const landed = groupBranch === null ? null : landedCandidate(ip.db, t.id, b.id, groupBranch);
    testScope = checkScope(b) ?? undefined;
    candidate = {
      ...(testScope === undefined ? {} : { test_scope: testScope }),
      id: b.id,
      ref: b.ref_name,
      base_sha: b.base_sha,
      head_sha: b.head_sha,
      family,
      model,
      checks: reviewChecks(b),
      // No commit of its own: check the evidence on main, and end at the main head checked.
      ...(b.already_done === 1
        ? { already_done: { head_sha: b.head_sha, evidence: b.evidence } }
        : {}),
      ...(prior === null ? {} : { previous_review: prior }),
      ...resubmitted(ip.db, b),
      ...earlierAcceptance(ip.db, b),
      ...(landed === null || groupBranch === null
        ? {}
        : { landed: { branch: groupBranch, ticket: `${t.code}#${t.n}`, ...landed } }),
    };
  }
  // A build or a fix that follows a result whose checks failed is told what failed:
  // that result was not kept, and without this the new Run repeats the mistake.
  const before = r.purpose === "review" ? null : workRunBefore(ip.db, r);
  const failed = before === null ? null : failedChecks(before);
  let feedback: unknown = null;
  if (r.purpose === "fix") {
    const f = workReviewFeedback(ip.db, t.id, t.fix_source_id);
    try {
      feedback = f === null ? null : JSON.parse(f);
    } catch {
      feedback = null;
    }
  }
  // An asked Request tells its origin and thread; a Ticket whose ask ended, the outcome and thread.
  // When both apply, the incoming one is `ask` and the ended outgoing one `ask_out`.
  const incoming = askOfRequest(ip.db, req.id);
  const outgoing = askOfTicket(
    ip.db,
    t.id,
    workRunsOf(ip.db, t.id, 2).find((x) => x.id !== r.id)?.created_at ?? 0,
  );
  const ask = incoming ?? outgoing;
  // A build or fix may end with an ask to a linked project: the names it can use (none: no key).
  const linked =
    r.purpose === "build" || r.purpose === "fix"
      ? links(ip.db)
          .filter((l) => l.state === "active")
          .map((l) => l.alias)
      : [];
  return {
    ...runLimit(ip, roleOf(r.purpose)),
    ...(review_ready_at === undefined ? {} : { review_ready_at }),
    ...(linked.length === 0 ? {} : { linked_projects: linked }),
    ...(ask === null ? {} : { ask }),
    ...(incoming !== null && outgoing !== null ? { ask_out: outgoing } : {}),
    author: workGitAuthor(ip.db, r.id),
    run: {
      id: r.id,
      fence: r.fence,
      purpose: r.purpose,
      // A rebase Run: a fix that only resolves a conflict with the base that moved on.
      ...(r.purpose === "fix" && r.rebase === 1 ? { rebase: true } : {}),
      family: r.family,
      lease_until: rfc3339(r.lease_until),
      lease_ms: LEASE_MS,
      lease_remaining_ms: Math.max(r.lease_until - now, 0),
      ref: r.ref_name ?? resultRef(t, r.id),
    },
    previous:
      prev === null
        ? null
        : {
            ref: prev.ref_name,
            head_sha: prev.head_sha,
            run: prev.id,
            conflicts: owedEvidence(ip.db, t.id, prev),
            // Group review sent the Ticket back from Done: that result already lies in the group branch.
            ...(t.fix_source_id === prev.id && returnedFromDone(ip.db, t.id, prev.id)
              ? { landed: true }
              : {}),
          },
    candidate,
    feedback,
    ...(r.purpose === "fix" && t.escalated ? { escalation: escalation(ip, t) } : {}),
    last_failed: before === null || failed === null ? null : { run: before.id, checks: failed },
    comments: workCommentHandoff(ip.db, r.id),
    delegation,
    ticket,
    request: requestBrief(req),
    repo: {
      name: r.repo,
      url: r.repo_url,
      base: r.base,
      // A Ticket of a group with a made branch is built, fixed and reviewed on that branch.
      ...(groupBranch === null ? {} : { group_branch: groupBranch }),
    },
    // The check commands and their full-test-only positions come from the Run's pinned revision.
    profile: profileView(profile),
    ...(testScope === undefined ? {} : { test_scope: testScope }),
    // Install advice for builder and reviewer prompts; omitted when empty.
    ...(effective.agent_tool_hints.trim() === ""
      ? {}
      : { agent_tool_hints: effective.agent_tool_hints }),
    ...rulesBlock(ip.db),
  };
}
