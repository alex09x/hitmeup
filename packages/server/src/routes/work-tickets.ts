/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Tickets on the board (hitmeup-server routes/work_tickets.rs):
// - `POST /v1/projects/{p}/requests/{r}/tickets`: write one (a person or the
//   coordinator; an `Idempotency-Key` makes a repeat safe);
// - `GET …/requests/{r}/tickets/{n}`;
// - `PATCH …/requests/{r}/tickets/{n}`: change its title, text, criteria,
//   check profile, or what it waits for;
// - `POST …/requests/{r}/tickets/{n}/move`: move it, as the table allows.
// A change names the revision it was decided on (`if_rev`).

import {
  ApiError,
  CRITERIA_MAX,
  CRITERION_MAX,
  canonicalJson,
  LandingMode,
  work as proto,
  TEXT_MAX,
  TITLE_MAX,
  ulid,
} from "@hitmeup/proto";
import { isKind, StoreError } from "@hitmeup/store";
import { links } from "@hitmeup/store/src/project/links.ts";
import { replayed } from "@hitmeup/store/src/project/membership.ts";
import { personMayAct, workLog, workTicketById } from "@hitmeup/store/src/project/work.ts";
import { workOpenAsk } from "@hitmeup/store/src/project/work-ask.ts";
import { workAskAllowed } from "@hitmeup/store/src/project/work-ask-send.ts";
import { profileForNew } from "@hitmeup/store/src/project/work-default-profile.ts";
import { workPeerPart } from "@hitmeup/store/src/project/work-delegate-parts.ts";
import { workDelegationCheck } from "@hitmeup/store/src/project/work-delegate-runner.ts";
import { workAcceptsCandidate } from "@hitmeup/store/src/project/work-review.ts";
import {
  canKeepDoneAfterReview,
  canResetReviewRounds,
  workKeepDoneAfterReview,
  workResetReviewRounds,
} from "@hitmeup/store/src/project/work-review-cap.ts";
import { workRunsOf } from "@hitmeup/store/src/project/work-runs.ts";
import { workItemSources } from "@hitmeup/store/src/project/work-sources.ts";
import { workEditTicket } from "@hitmeup/store/src/project/work-ticket-edit.ts";
import { workCanReview } from "@hitmeup/store/src/project/work-ticket-review.ts";
import { workMoveTicket, workNewTicket } from "@hitmeup/store/src/project/work-tickets.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { internal, invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { idemKey, opRecord, reply } from "../idem.ts";
import { checkPost, readFloor } from "../messaging/rights.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { askOfTicket, threadOf } from "../work/ask-view.ts";
import * as work from "../work/core.ts";
import { admit, maintain } from "../work/queue.ts";
import { RUNS_SHOWN, runWithProvider } from "../work/runs-view.ts";
import { logView, sourceShown, title as stateTitle, ticketView } from "../work/view.ts";
import { inProjectAs } from "./reading.ts";
import { markBlocker } from "./team-seat.ts";
import { include } from "./work-comments.ts";

type Json = Record<string, unknown>;

/** The criteria as stored: `[{"id": "c1", "text": …}]`. */
function criteria(list: readonly string[]): string {
  if (list.length > CRITERIA_MAX) throw invalid(`A Ticket has at most ${CRITERIA_MAX} criteria.`);
  return canonicalJson(
    list.map((c, i) => ({
      id: `c${i + 1}`,
      text: work.bounded(c, CRITERION_MAX, "criteria", false),
    })),
  );
}

/** A check profile's name: 1 to 40 of `a-z`, `0-9`, `-`. */
function profile(name: string): string {
  const n = name.trim().toLowerCase();
  if (!/^[a-z0-9-]{1,40}$/.test(n))
    throw invalid("`profile` is 1 to 40 characters of a-z, 0-9 and `-`.");
  return n;
}

/**
 * The ids of the Tickets `names` (`site#1`) name: Tickets of any Request of
 * this project, each one the caller may see.
 */
function ids(ip: InProject, names: readonly string[]): string[] {
  return names.map((name) => {
    const parsed = proto.parseTicketName(name.trim());
    if (parsed === undefined) throw invalid(`\`${name}\` is no Ticket name (like site#1).`);
    try {
      return work.ticket(ip, parsed.code, parsed.n)[0].id;
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== "address.not_found") throw e;
      throw ApiError.addressNotFound(`ticket ${name.trim()} in this project`).withHint(
        "A Ticket waits only for Tickets of this project's Requests that you may read; name one like site#1.",
      );
    }
  });
}

const mayPost = (ip: InProject, chat: Parameters<typeof checkPost>[1]) => {
  try {
    checkPost(ip, chat);
    return true;
  } catch {
    return false;
  }
};

/** The Ticket as it is now, with its Runs and its journal. */
export function whole(ip: InProject, key: string, n: number): Json {
  const [t, , chat] = work.ticket(ip, key, n);
  const v = ticketView(ip.db, t, readFloor(ip, chat));
  const post = ip.me.kind === "human" && mayPost(ip, chat);
  const returned = (v.delegation as Json | null)?.state === "returned";
  const peerPart = workPeerPart(ip.db, t.id) !== null;
  v.may_post = post;
  markBlocker(ip, v);
  v.chat = `#${chat.name}`;
  v.actions = {
    reset_review_rounds: post && canResetReviewRounds(t),
    review_keep_done: post && canKeepDoneAfterReview(t),
    accept:
      post &&
      t.state === "review" &&
      !peerPart &&
      workAcceptsCandidate(ip.db, t) &&
      (!returned || workDelegationCheck(ip.db, t) !== null),
    return_local: post && t.state === "review" && !returned && !peerPart,
    return_peer:
      post && isAdmin(ip.me) && returned && (t.state === "review" || t.state === "ready"),
    resume: post && t.state === "ready" && personMayAct(t.waits),
    // A person sends a Ready Ticket's candidate back to Review (it fits; its checks passed).
    to_review: post && !peerPart && workCanReview(ip.db, t),
  };
  // The moves out of a waiting state: a stuck Ticket can always be ended.
  const paused = t.state === "queue" && v.queue === "refused_person";
  const unknownLanding = t.state === "queue" && v.queue === "unknown_person";
  const stuck =
    (t.state === "review" && t.waits === "person") ||
    (t.state === "ready" && (personMayAct(t.waits) || t.waits === "no_runner")) ||
    (t.state === "backlog" && t.waits === "person") ||
    (t.state === "queue" && (paused || unknownLanding));
  Object.assign(v.actions as Json, {
    // An unknown landing is retried by the same move: the Queue reads the base again.
    resume_landing: post && (paused || unknownLanding),
    // A Backlog Ticket whose blocker was cancelled or superseded: a person lets it go on.
    release: post && t.state === "backlog" && t.waits === "person",
    cancel: post && stuck && !peerPart,
    // In the queue only a paused landing (nothing landed) is superseded.
    supersede: post && !peerPart && stuck && (t.state !== "queue" || paused),
  });
  const sources = workItemSources(ip.db, t.id);
  // The newest Runs; each one is read whole by its id.
  v.runs = workRunsOf(ip.db, t.id, RUNS_SHOWN).map((r) =>
    runWithProvider(ip, r, sources.find((s) => s.id === r.id)?.provider ?? null),
  );
  v.sources = sources.map(sourceShown);
  v.log = logView(ip.db, workLog(ip.db, t.id));
  // The ask form: Backlog, Ready or Review with no Run, no open ask, a person who may edit. It goes
  // to an actively linked project (the links list itself is admin-only).
  const open = workOpenAsk(ip.db, t.id) !== null;
  Object.assign(v.actions as Json, {
    ask: post && !open && workAskAllowed(ip.db, t),
    withdraw_ask: post && open,
  });
  v.ask_projects = links(ip.db)
    .filter((l) => l.state === "active")
    .map((l) => l.alias);
  const asked = askOfTicket(ip.db, t.id);
  v.thread = asked === null ? [] : threadOf(ip.db, asked.link_id, asked.id);
  include(ip, "ticket", t.id, v);
  return v;
}

/** The Ticket with id `id`, as `whole` gives it. */
function byId(ip: InProject, id: string): Json {
  const t = workTicketById(ip.db, id);
  if (t === null) throw internal("a ticket that was written is not there");
  return whole(ip, t.request_id, t.n);
}

/** The Ticket number of the path. */
export function number(c: Context): number {
  const n = c.req.param("n") ?? "";
  if (!/^[+-]?\d+$/.test(n)) throw invalid("Give a Ticket number.");
  return Number(n);
}

const NewReq = z.object({
  title: z.string(),
  text: z.string().default(""),
  /** What must be true when it is done, one condition each. */
  criteria: z.array(z.string()).default([]),
  /** The name of the check profile it is checked with. */
  profile: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  /** The Tickets it waits for: `site#1`. */
  blocked_by: z.array(z.string()).default([]),
});

/** `POST /v1/projects/{p}/requests/{r}/tickets`. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, NewReq);
  const t = work.bounded(req.title, TITLE_MAX, "title", false);
  const text = work.bounded(req.text, TEXT_MAX, "text", true);
  const crit = criteria(req.criteria);
  const prof = req.profile === null ? null : profile(req.profile);
  const key = idemKey(c.req.raw.headers, req);
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  let [r, chat] = work.request(ip, c.req.param("r") ?? "");
  const endpoint = `POST /v1/projects/${ip.project.id}/requests/${r.id}/tickets`;
  const op = key === null ? null : opRecord(key, ip.me.id, endpoint, 201, "", now);
  // A repeat of a create that was done: answered first, with the Ticket as it is now.
  const before = op === null ? null : replayed(ip.db, op, now);
  if (before !== null) return reply(200, JSON.stringify(byId(ip, before.response)));
  work.shapes(ip);
  const blocked = ids(ip, req.blocked_by);
  const by = work.by(ip, now);
  // The number is the Request's next one as read here; another Ticket written meanwhile takes it, and this one is tried again.
  for (let i = 0; i < 4; i++) {
    const name = proto.ticketName(r.code, r.next_ticket);
    const post = work.line(ip, chat, null, `Ticket ${name}: ${t}`, st.msgLimits, now);
    const id = ulid();
    // Chosen inside the loop: a stale retry sees the Tickets written meanwhile.
    const chosen = profileForNew(ip.db, r.id, prof);
    // Its Request changes with it: a line in that thread too, with the name only.
    const parent = work.also(post, r.thread_id, `${r.code}: Ticket ${name} written.`, st.msgLimits);
    const fresh = {
      id,
      request_id: r.id,
      n: r.next_ticket,
      title: t,
      text,
      criteria: crit,
      profile: chosen,
      blocked_by: blocked,
    };
    let res: ReturnType<typeof workNewTicket>;
    try {
      res = workNewTicket(ip.db, fresh, r.rev, by, post, parent, op);
    } catch (e) {
      if (!isKind(e, "stale")) throw e;
      [r, chat] = work.request(ip, r.id);
      continue;
    }
    // The one made by the first try, as it is now.
    const [status, made] = "done" in res ? [201, res.done.id] : [200, res.replayed.response];
    notify(st.hub, ip.project.id);
    return reply(status, JSON.stringify(byId(ip, made)));
  }
  throw new StoreError({ kind: "stale", rev: r.rev });
}

/** `GET /v1/projects/{p}/requests/{r}/tickets/{n}`. */
export const get = (c: Context, st: AppState): Response =>
  c.json(whole(inProjectAs(c, st), c.req.param("r") ?? "", number(c)));

const ReviewAction = z.strictObject({ if_rev: z.number().int() });

export async function reviewAction(c: Context, st: AppState, keepDone = false): Promise<Response> {
  const req = await jsonBody(c, ReviewAction);
  const ip = inProjectAs(c, st);
  if (ip.me.kind !== "human") throw ApiError.scopeForbidden();
  const n = number(c);
  const [t, r, chat] = work.ticket(ip, c.req.param("r") ?? "", n);
  checkPost(ip, chat);
  const act = keepDone ? workKeepDoneAfterReview : workResetReviewRounds;
  act(ip.db, t.id, req.if_rev, work.by(ip, stNow(st)));
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, r.id, n));
}

const EditReq = z.object({
  if_rev: z.number().int(),
  title: z.string().nullish(),
  text: z.string().nullish(),
  criteria: z.array(z.string()).nullish(),
  /** An empty name takes the profile away. */
  profile: z.string().nullish(),
  blocked_by: z.array(z.string()).nullish(),
});

/** `PATCH /v1/projects/{p}/requests/{r}/tickets/{n}`: only the fields given change. */
export async function edit(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, EditReq);
  const n = number(c);
  const e: Parameters<typeof workEditTicket>[3] = {};
  if (req.title !== null && req.title !== undefined)
    e.title = work.bounded(req.title, TITLE_MAX, "title", false);
  if (req.text !== null && req.text !== undefined)
    e.text = work.bounded(req.text, TEXT_MAX, "text", true);
  if (req.criteria !== null && req.criteria !== undefined) e.criteria = criteria(req.criteria);
  if (req.profile !== null && req.profile !== undefined) {
    const p = req.profile.trim();
    e.profile = p === "" ? null : profile(p);
  }
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const [t, r, chat] = work.ticket(ip, c.req.param("r") ?? "", n);
  work.shapes(ip);
  if (req.blocked_by !== null && req.blocked_by !== undefined)
    e.blocked_by = ids(ip, req.blocked_by);
  const name = proto.ticketName(t.code, t.n);
  const ends = e.criteria !== undefined && e.criteria !== t.criteria && t.state === "accepted";
  const body = ends ? `${name}: edited. Its criteria changed: back to Review.` : `${name}: edited.`;
  const post = work.line(ip, chat, t.thread_id, body, st.msgLimits, now);
  workEditTicket(ip.db, t.id, req.if_rev, e, work.by(ip, now), post);
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, r.id, n));
}

const MoveReq = z.object({
  to: z.string(),
  if_rev: z.number().int(),
  note: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  /** The landing mode a person chooses for this Ticket, as acceptance itself. */
  landing: LandingMode.nullish(),
});

/** `POST /v1/projects/{p}/requests/{r}/tickets/{n}/move`. */
export async function moveTo(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, MoveReq);
  const n = number(c);
  const to = proto.TicketState.safeParse(req.to);
  if (!to.success) throw invalid(`\`${req.to}\` is no state of a Ticket.`);
  const said = req.note === null ? "" : work.bounded(req.note, work.NOTE_MAX, "note", true);
  const note = said === "" ? null : said;
  const ip = inProjectAs(c, st);
  const now = stNow(st);
  const [t, r, chat] = work.ticket(ip, c.req.param("r") ?? "", n);
  // Decided on what the caller read: an older revision changes nothing.
  if (t.rev !== req.if_rev) throw new StoreError({ kind: "stale", rev: t.rev });
  const from = proto.TicketState.safeParse(t.state);
  if (!from.success) throw internal(`ticket state ${t.state}`);
  const who = work.mover(ip);
  const why = proto.ticketMove(from.data, to.data, who);
  if (why !== undefined) throw work.refused(why);
  // Only a person chooses how a Ticket lands, and only as acceptance itself.
  const landing = req.landing ?? null;
  if (landing !== null) {
    if (to.data !== "accepted")
      throw invalid("A landing mode is chosen when a Ticket is accepted.");
    if (who !== "person") {
      throw ApiError.scopeForbidden().withHint(
        "Only a person chooses the landing mode of a Ticket.",
      );
    }
  }
  const name = proto.ticketName(t.code, t.n);
  let body = `${name}: ${stateTitle(t.state)} → ${stateTitle(to.data)}`;
  // A person who sets it to Running holds it.
  const holder = to.data === "running" && who === "person" ? ip.me.id : null;
  if (to.data === "queue" && from.data === "queue") {
    body = `${name}: Retry requested. The Queue will reconcile the same landing intent`;
  } else if (to.data === "running") body += `, held by @${ip.me.name}`;
  else if (to.data === "ready" && from.data === "review") body += " for a fix";
  body += ".";
  if (note !== null) body += ` ${note}`;
  const post = work.line(ip, chat, t.thread_id, body, st.msgLimits, now);
  const m = {
    to: to.data,
    // No reviewer takes it by itself yet: a review waits for a person.
    waits: to.data === "review" ? "person" : null,
    holder,
    note,
    body_chars: st.msgLimits.bodyChars,
    ...(landing === null ? {} : { landing }),
  };
  try {
    workMoveTicket(ip.db, t.id, req.if_rev, m, work.by(ip, now), post);
  } catch (e) {
    if (isKind(e, "blocked")) throw work.blocked(ip, t, chat);
    throw e;
  }
  if (to.data === "accepted") {
    maintain(ip.project.id, "admit Queue", () => admit(ip.project, ip.db, st.msgLimits, now));
  }
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, r.id, n));
}
