/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board's routes under `/v1` (hitmeup-server work/mod.rs routes and the
// routers it merges). The rest of the board's routes join here as they are
// ported.

import type { Context } from "hono";
import * as team from "../routes/team.ts";
import * as ask from "../routes/work-ask.ts";
import * as board from "../routes/work-board.ts";
import * as comments from "../routes/work-comments.ts";
import * as coordinate from "../routes/work-coordinate.ts";
import * as delegate from "../routes/work-delegate.ts";
import * as fixRounds from "../routes/work-fix-rounds.ts";
import * as groups from "../routes/work-groups.ts";
import * as issues from "../routes/work-issues.ts";
import * as lead from "../routes/work-lead.ts";
import * as planLead from "../routes/work-plan-lead.ts";
import * as planReview from "../routes/work-plan-review.ts";
import * as queue from "../routes/work-queue.ts";
import * as clean from "../routes/work-queue-clean.ts";
import * as flaky from "../routes/work-queue-flaky.ts";
import * as groupEnd from "../routes/work-queue-groups.ts";
import * as merges from "../routes/work-queue-merges.ts";
import * as queueStats from "../routes/work-queue-stats.ts";
import * as repoLink from "../routes/work-repo-link.ts";
import * as requests from "../routes/work-requests.ts";
import * as rules from "../routes/work-rules.ts";
import * as runEnd from "../routes/work-run-end.ts";
import * as runs from "../routes/work-runs.ts";
import * as setup from "../routes/work-setup.ts";
import * as shape from "../routes/work-shape.ts";
import * as workStream from "../routes/work-stream.ts";
import * as requeue from "../routes/work-ticket-requeue.ts";
import * as tickets from "../routes/work-tickets.ts";
import type { AppState } from "../state.ts";
import * as groupMerges from "../worker/group-merges.ts";

type Handler = (c: Context, st: AppState) => Response | Promise<Response>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Register the board's routes with `on`. */
export function workRoutes(on: (method: Method, path: string, h: Handler) => void): void {
  const r = "/projects/:p/requests";
  on("POST", r, requests.create);
  on("GET", r, requests.list);
  on("GET", `${r}/:r`, requests.get);
  on("PUT", `${r}/:r/spec`, requests.spec);
  on("POST", `${r}/:r/move`, requests.moveTo);
  on("POST", `${r}/:r/group/move`, groups.move);
  on("POST", "/projects/:p/request-groups/:g/merge", groups.merge);
  on("POST", "/projects/:p/request-groups/:g/merge/cancel", groups.cancelMerge);
  on("POST", `${r}/:r/group/take-out`, groups.takeOut);
  on("POST", `${r}/:r/approve`, issues.approve);
  on("POST", `${r}/:r/reject`, issues.reject);
  on("POST", `${r}/:r/tickets`, tickets.create);
  on("GET", `${r}/:r/tickets/:n`, tickets.get);
  on("PATCH", `${r}/:r/tickets/:n`, tickets.edit);
  on("POST", `${r}/:r/tickets/:n/review-rounds/reset`, tickets.reviewAction);
  on("POST", `${r}/:r/tickets/:n/review-keep-done`, (c, st) => tickets.reviewAction(c, st, true));
  on("POST", `${r}/:r/tickets/:n/move`, tickets.moveTo);
  on("POST", `${r}/:r/tickets/:n/requeue`, requeue.requeue);
  on("POST", `${r}/:r/tickets/:n/review-again`, requeue.reviewAgain);
  on("POST", `${r}/:r/tickets/:n/ask`, ask.send);
  on("POST", `${r}/:r/tickets/:n/ask/withdraw`, ask.withdraw);
  on("POST", `${r}/:r/tickets/:n/ask/decide`, ask.decide);
  on("GET", `${r}/:r/tickets/:n/ask/thread`, ask.ticketThread);
  on("POST", `${r}/:r/tickets/:n/ask/thread`, ask.postTicketThread);
  on("GET", `${r}/:r/thread`, ask.requestThreadGet);
  on("POST", `${r}/:r/thread`, ask.postRequestThread);
  const p = "/projects/:p";
  on("GET", `${p}/repos`, setup.repos);
  on("PUT", `${p}/repos/:name`, setup.setRepo);
  on("PUT", `${p}/repos/:name/author`, setup.setAuthor);
  on("PUT", `${p}/repos/:name/link`, repoLink.setLink);
  on("POST", `${p}/repos/:name/issues`, issues.intake);
  on("GET", `${p}/issue-batches`, issues.batches);
  on("GET", `${p}/request-groups`, groups.list);
  on("POST", `${p}/request-groups`, groups.create);
  on("GET", `${p}/request-groups/:g`, groups.get);
  on("POST", `${p}/request-groups/:g/approve`, groups.approve);
  on("POST", `${p}/request-groups/:g/release/retry`, groups.retryRelease);
  on("POST", `${p}/request-groups/:g/resume`, groups.resume);
  on("POST", `${p}/request-groups/:g/urgent`, groups.urgent);
  on("GET", `${p}/release-train`, groups.trainStatus);
  on("POST", `${p}/release-train/now`, groups.releaseNow);
  on("GET", `${p}/fix-rounds`, fixRounds.get);
  on("PUT", `${p}/fix-rounds`, fixRounds.set);
  on("GET", `${p}/profiles`, setup.profiles);
  on("PUT", `${p}/profiles/:name`, setup.setProfile);
  on("GET", `${p}/profiles/:name`, setup.profile);
  on("GET", `${p}/rules`, rules.get);
  on("PUT", `${p}/rules`, rules.save);
  on("GET", `${p}/rules/revisions`, rules.revisions);
  on("GET", `${p}/runners`, setup.runners);
  on("PUT", `${p}/runners/:agent/:device`, setup.allowRunner);
  on("DELETE", `${p}/runners/:agent/:device`, setup.revokeRunner);
  on("PUT", `${p}/queue/devices/:agent/:device`, queue.enroll);
  on("POST", `${p}/queue/claim`, queue.claim);
  on("POST", `${p}/queue/branches`, queue.branches);
  on("POST", `${p}/queue/branches/:code/made`, queue.branchDone);
  on("POST", `${p}/queue/branches/:code/behind`, queue.branchBehindRoute);
  on("POST", `${p}/queue/branches/:code/conflict`, merges.conflictRoute);
  on("GET", `${p}/queue/stats`, queueStats.statsRoute);
  on("POST", `${p}/queue/merges`, merges.readyRoute);
  on("POST", `${p}/queue/merges/:code/landing`, merges.landingRoute);
  on("GET", "/worker/group-merge-jobs", groupMerges.jobs);
  on("POST", "/worker/projects/:p/groups/:code/merge/claim", groupMerges.claim);
  on("POST", "/worker/projects/:p/groups/:code/merge/result", groupMerges.report);
  on("POST", "/worker/projects/:p/groups/:code/merge/refused", groupMerges.refused);
  on("POST", `${p}/queue/groups`, groupEnd.endJobsRoute);
  on("POST", `${p}/queue/groups/:code/report`, groupEnd.endReportRoute);
  on("POST", `${p}/queue/flaky`, flaky.flakyRoute);
  on("POST", `${p}/queue/cleanup`, clean.listRoute);
  on("POST", `${p}/queue/cleanup/:code/done`, clean.doneRoute);
  on("POST", `${p}/queue/:id/step`, queue.step);
  on("POST", `${p}/runs/claim`, runs.claim);
  on("GET", `${p}/runs/:id`, runs.get);
  on("POST", `${p}/runs/:id/renew`, runs.renew);
  on("POST", `${p}/runs/:id/withdraw`, runs.withdraw);
  on("POST", `${p}/runs/:id/activity`, runEnd.runActivity);
  on("POST", `${p}/runs/:id/end`, runEnd.end);
  on("POST", `${p}/shape-runs/:id/activity`, runEnd.shapeActivity);
  const d = `${p}/delegations`;
  on("GET", d, delegate.list);
  on("POST", d, delegate.offer);
  on("PUT", `${d}/maps/:peer/:name`, delegate.setMapping);
  on("POST", `${d}/cancel`, delegate.cancel);
  on("POST", `${d}/return`, delegate.returnToPeer);
  on("POST", `${d}/:peer/:id/admit`, delegate.admit);
  on("POST", `${p}/ask-jobs/claim`, coordinate.claim);
  on("POST", `${p}/ask-jobs/renew`, coordinate.renew);
  on("POST", `${p}/ask-jobs/end`, coordinate.end);
  on("POST", `${p}/shape-runs/claim`, shape.claim);
  on("POST", `${p}/shape-runs/:id/renew`, shape.renew);
  on("POST", `${p}/shape-runs/:id/end`, shape.end);
  on("POST", `${p}/lead-runs/claim`, lead.claim);
  on("POST", `${p}/lead-runs/:id/renew`, lead.renew);
  on("POST", `${p}/lead-runs/:id/end`, lead.end);
  on("POST", `${r}/:r/tickets/:n/lead/answer`, lead.answer);
  on("POST", `${p}/plan-reviews/claim`, planReview.claim);
  on("POST", `${p}/plan-reviews/:id/renew`, planReview.renew);
  on("POST", `${p}/plan-reviews/:id/end`, planReview.end);
  on("POST", `${r}/:r/plan-decision`, planReview.decide);
  on("POST", `${p}/plan-leads/claim`, planLead.claim);
  on("POST", `${p}/plan-leads/:id/renew`, planLead.renew);
  on("POST", `${p}/plan-leads/:id/end`, planLead.end);
  on("POST", `${r}/:r/answer`, shape.answer);
  on("POST", `${r}/:r/return`, shape.returnDraft);
  on("GET", "/projects/:p/board", board.board);
  on("GET", "/projects/:p/team", team.get);
  on("GET", "/work-stream", workStream.subscribe);
  on("GET", "/projects/:p/waiting", board.waiting);
  on("POST", `${r}/:r/comment-retire`, comments.retire);
  for (const item of [`${r}/:r`, `${r}/:r/tickets/:n`]) {
    on("POST", `${item}/comment-return`, comments.returnWithComments);
    on("POST", `${item}/comments/:thread/settle`, comments.settle);
  }
}
