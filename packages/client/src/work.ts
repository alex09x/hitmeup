/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board: Requests, their Tickets, and what waits for a person
// (crates/hitmeup-client/src/work.rs). A change names the revision it was
// decided on (`if_rev`); the server answers `work.stale` for an older one.

import type { lead, planReview, SaveRulesRequest, shape } from "@hitmeup/proto";
import type { z } from "zod";
import { patchJson, postJson, putJson } from "./admin.ts";
import type { Client } from "./client.ts";
import { getJson, json } from "./messaging.ts";
import { segment } from "./types.ts";

const requests = (p: string) => `/v1/projects/${segment(p)}/requests`;
const request = (p: string, code: string) => `${requests(p)}/${segment(code)}`;
const ticket = (p: string, code: string, n: number) => `${request(p, code)}/tickets/${n}`;

/** A move to state `to`, decided on revision `ifRev`. */
export interface Move {
  to: string;
  ifRev: number;
  note?: string;
}
const moveBody = (m: Move) => ({ to: m.to, if_rev: m.ifRev, note: m.note ?? null });

/** Write a Request: `{chat, title, text?, code?}`; with `key`, a retry answers with the first. */
export const requestNew = (c: Client, p: string, body: unknown, key?: string) =>
  json(c, "POST", requests(p), body, key);

/** The Requests the caller may see; `states` such as `inbox,shaping`. */
export const requestList = (c: Client, p: string, states?: string) =>
  getJson(c, states === undefined ? requests(p) : `${requests(p)}?state=${segment(states)}`);

/** One Request with its Tickets and its journal. */
export const requestGet = (c: Client, p: string, code: string) => getJson(c, request(p, code));

/** Write a Request's spec. */
export const requestSpec = (c: Client, p: string, code: string, spec: string, ifRev: number) =>
  putJson(c, `${request(p, code)}/spec`, { spec, if_rev: ifRev });

/** Answer the shaping agent's questions. */
export const requestAnswer = (c: Client, p: string, code: string, answer: shape.Answer) =>
  postJson(c, `${request(p, code)}/answer`, answer);

/** Send a Request back to shaping with a note. */
export const requestReturn = (c: Client, p: string, code: string, ifRev: number, note: string) =>
  postJson(c, `${request(p, code)}/return`, { if_rev: ifRev, note });

const planReviews = (p: string) => `/v1/projects/${segment(p)}/plan-reviews`;

/** A reviewer claims the oldest plan waiting for a review; `key` makes a retry answer with the first claim. */
export const planReviewClaim = (c: Client, p: string, key: string, machine?: string) =>
  postJson(c, `${planReviews(p)}/claim`, { key, ...(machine === undefined ? {} : { machine }) });

/** Keep plan review `id` (at `fence`) for another lease. */
export const planReviewRenew = (c: Client, p: string, id: string, fence: number) =>
  postJson(c, `${planReviews(p)}/${segment(id)}/renew`, { fence });

/** End plan review `id` with the reviewer's result: approve, return with remarks, or call a person. */
export const planReviewEnd = (
  c: Client,
  p: string,
  id: string,
  fence: number,
  key: string,
  review: planReview.PlanReviewResult,
) => postJson(c, `${planReviews(p)}/${segment(id)}/end`, { fence, key, review });

/** End plan review `id` as failed, with the reason. */
export const planReviewFail = (
  c: Client,
  p: string,
  id: string,
  fence: number,
  key: string,
  failed: string,
) => postJson(c, `${planReviews(p)}/${segment(id)}/end`, { fence, key, failed });

/** A person decides the question of a plan review: picks an option (the plan is approved), or returns the draft. */
export const requestPlanDecision = (
  c: Client,
  p: string,
  code: string,
  decision: planReview.PlanDecision,
) => postJson(c, `${request(p, code)}/plan-decision`, decision);

/** Move a Request. */
export const requestMove = (c: Client, p: string, code: string, m: Move) =>
  postJson(c, `${request(p, code)}/move`, moveBody(m));

/** Approve a Request of an external author that waits; `ifRev` is optional. */
export const requestApprove = (c: Client, p: string, code: string, ifRev?: number, note?: string) =>
  postJson(c, `${request(p, code)}/approve`, { if_rev: ifRev ?? null, note: note ?? null });

/** Reject (cancel) a Request of an external author that waits. */
export const requestReject = (c: Client, p: string, code: string, ifRev?: number, note?: string) =>
  postJson(c, `${request(p, code)}/reject`, { if_rev: ifRev ?? null, note: note ?? null });

/** Write a Ticket: `{title, text?, criteria?, profile?, blocked_by?}`; with `key`, retry-safe. */
export const ticketNew = (c: Client, p: string, code: string, body: unknown, key?: string) =>
  json(c, "POST", `${request(p, code)}/tickets`, body, key);

/** One Ticket with its journal. */
export const ticketGet = (c: Client, p: string, code: string, n: number) =>
  getJson(c, ticket(p, code, n));

/** Change a Ticket: `{if_rev, title?, text?, criteria?, profile?, blocked_by?}`. */
export const ticketEdit = (c: Client, p: string, code: string, n: number, body: unknown) =>
  patchJson(c, ticket(p, code, n), body);

/** Move a Ticket. */
export const ticketMove = (c: Client, p: string, code: string, n: number, m: Move) =>
  postJson(c, `${ticket(p, code, n)}/move`, moveBody(m));

/** Put an accepted Ticket that waits for the lead because of its group back in the Queue (`ifRev` required). */
export const ticketRequeue = (c: Client, p: string, code: string, n: number, ifRev: number) =>
  postJson(c, `${ticket(p, code, n)}/requeue`, { if_rev: ifRev });

/** Schedule a fresh review of the Ticket's current candidate, with no rebuild (`ifRev` required). */
export const ticketReviewAgain = (c: Client, p: string, code: string, n: number, ifRev: number) =>
  postJson(c, `${ticket(p, code, n)}/review-again`, { if_rev: ifRev });

/** Every Request the caller may see, each with its Tickets. */
export const board = (c: Client, p: string) => getJson(c, `/v1/projects/${segment(p)}/board`);

/** What waits for the caller, each with the commands that clear it. */
export const waiting = (c: Client, p: string) => getJson(c, `/v1/projects/${segment(p)}/waiting`);

/** Ask a linked project from a Ticket: `{project, title, text?, if_rev?, idempotency_key?}`. */
export const ticketAsk = (c: Client, p: string, code: string, n: number, body: unknown) =>
  postJson(c, `${ticket(p, code, n)}/ask`, body);

/** Take the Ticket's open ask back: `{if_rev?}`. */
export const ticketAskWithdraw = (c: Client, p: string, code: string, n: number, body: unknown) =>
  postJson(c, `${ticket(p, code, n)}/ask/withdraw`, body);

/** Decide the Ticket's ask that stopped at the round limit: `{decision: "accept" | "work", if_rev?}`. */
export const ticketAskDecide = (c: Client, p: string, code: string, n: number, body: unknown) =>
  postJson(c, `${ticket(p, code, n)}/ask/decide`, body);

/** The thread of the Ticket's ask, in thread order. */
export const ticketThread = (c: Client, p: string, code: string, n: number) =>
  getJson(c, `${ticket(p, code, n)}/ask/thread`);

/** One more message of the Ticket's ask thread: `{body, message?}`. */
export const ticketThreadPost = (c: Client, p: string, code: string, n: number, body: unknown) =>
  postJson(c, `${ticket(p, code, n)}/ask/thread`, body);

/** The thread of the ask a Request came in by. */
export const requestThread = (c: Client, p: string, code: string) =>
  getJson(c, `${request(p, code)}/thread`);

/** One more message of the thread of the ask a Request came in by: `{body, message?}`. */
export const requestThreadPost = (c: Client, p: string, code: string, body: unknown) =>
  postJson(c, `${request(p, code)}/thread`, body);

const rulesPath = (p: string) => `/v1/projects/${segment(p)}/rules`;

/** The project's rules now: `{revision, text, keys, author, at}`; revision 0 with no text when none were saved. */
export const rulesGet = (c: Client, p: string) => getJson(c, rulesPath(p));

/**
 * Save the rules (an owner or admin). `base` is the revision the editor saw
 * (0 for none); `work.stale` when it is not the current one. The answer is
 * the revision saved; the same text and keys again answer with the current one.
 */
export const rulesSave = (c: Client, p: string, body: z.input<typeof SaveRulesRequest>) =>
  putJson(c, rulesPath(p), body);

/** The history of the rules, newest first, each revision with its author and time: `{current, revisions}`. */
export const rulesRevisions = (c: Client, p: string) => getJson(c, `${rulesPath(p)}/revisions`);

const leadRuns = (p: string) => `/v1/projects/${segment(p)}/lead-runs`;

/**
 * A runner of the coordinator role claims the oldest lead Run whose Ticket
 * waits for the lead: `{key, machine?, allowed?, provider?}`; the answer is
 * the hand-off, or `{run: null}`. The same key answers with the first claim;
 * with `replayOnly` only a claim already made with that key is answered.
 */
export const leadClaim = (
  c: Client,
  p: string,
  body: z.input<typeof lead.ClaimBody> | Record<string, unknown>,
  replayOnly = false,
) => postJson(c, `${leadRuns(p)}/claim${replayOnly ? "?replay_only=true" : ""}`, body);

/** Keep lead Run `id` (at `fence`) for another lease: `{lease_until}`. */
export const leadRenew = (c: Client, p: string, id: string, fence: number) =>
  postJson(c, `${leadRuns(p)}/${segment(id)}/renew`, { fence });

/** End lead Run `id` with the lead's one decision (and the Run's report). */
export const leadEnd = (
  c: Client,
  p: string,
  id: string,
  fence: number,
  key: string,
  decision: lead.Decision,
  report?: string,
) =>
  postJson(c, `${leadRuns(p)}/${segment(id)}/end`, {
    fence,
    key,
    decision,
    ...(report === undefined ? {} : { report }),
  });

/** End lead Run `id` as failed, with the reason; it counts as a lead round. */
export const leadFail = (
  c: Client,
  p: string,
  id: string,
  fence: number,
  key: string,
  failed: string,
) => postJson(c, `${leadRuns(p)}/${segment(id)}/end`, { fence, key, failed });

/** A person answers the lead's open question of a Ticket with `{option, text?}`, decided on `ifRev`. */
export const ticketLeadAnswer = (
  c: Client,
  p: string,
  code: string,
  n: number,
  answer: z.input<typeof lead.AnswerBody>,
  ifRev?: number,
) =>
  postJson(c, `${ticket(p, code, n)}/lead/answer`, {
    ...answer,
    ...(ifRev === undefined ? {} : { if_rev: ifRev }),
  });
