/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `ask --collect` results (hitmeup-server routes/collections.rs): `GET
// …/collections/{id}` (by the collection's id, its question's or its
// digest's) and the sweep that closes due collections. Also `GET
// …/proposals/{id}` (routes/proposals.rs): a post into another project's
// chat as its owner answered it.

import { ApiError } from "@hitmeup/proto";
import type { ServerDb } from "@hitmeup/store";
import { agentOwner } from "@hitmeup/store/src/project/agents.ts";
import {
  closeDueCollections,
  collectionCounts,
  collectionPage,
} from "@hitmeup/store/src/project/collections.ts";
import { proposal, proposalChat } from "@hitmeup/store/src/project/proposals.ts";
import { shownNameOf } from "@hitmeup/store/src/project/remote-names.ts";
import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { invalid } from "../errors.ts";
import { type EventHub, notify } from "../hub.ts";
import { chatBy, readableMessage } from "../messaging/chat.ts";
import { proposalView } from "../messaging/propose.ts";
import { scopeAllows } from "../messaging/rights.ts";
import type { InProject } from "../projects.ts";
import { getProjectDb, type Projects } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import type { AppState } from "../state.ts";
import { inProjectAs, intParam } from "./reading.ts";

/** Whether a refused read means "not for you" (then: not found), as opposed to a failure that must surface. */
const refused = (e: unknown) =>
  e instanceof ApiError &&
  ["address.not_found", "scope.forbidden", "message.deleted"].includes(e.code);

/** `readableMessage`, or null when it is refused. */
function readable(ip: InProject, id: string) {
  try {
    return readableMessage(ip, id)[0];
  } catch (e) {
    if (refused(e)) return null;
    throw e;
  }
}

/**
 * `GET /v1/projects/{p}/collections/{id}`: whoever can read the question sees
 * the result, a page of respondents at a time; an answer's body only where
 * they can read it.
 */
export function get(c: Context, st: AppState): Response {
  const raw = c.req.query("limit");
  const n = intParam(raw);
  if (raw !== undefined && n === null) throw invalid("`limit` is a number.");
  const limit = Math.min(500, Math.max(1, n ?? 100));
  const after = c.req.query("after") ?? null;
  const ip = inProjectAs(c, st);
  const id = c.req.param("id") ?? "";
  const notFound = () => ApiError.addressNotFound(`collection ${id}`);
  const col = collectionPage(ip.db, id, after, limit + 1);
  if (col === null || readable(ip, col.question_id) === null) throw notFound();
  const more = col.respondents.length > limit;
  const page = col.respondents.slice(0, limit);
  const respondents = page.map((r) => {
    let answer: Record<string, unknown> | null = null;
    if (r.answer_id !== null) {
      const m = readable(ip, r.answer_id);
      answer =
        m === null
          ? { id: r.answer_id }
          : {
              id: r.answer_id,
              body: m.body,
              at: r.answered_at === null ? null : rfc3339(r.answered_at),
            };
    }
    return {
      principal: { id: r.principal_id, name: shownNameOf(ip.db, r.principal_id) },
      answer,
      outcome: r.outcome,
    };
  });
  let summary: Record<string, number> | null = null;
  if (col.closed_at !== null) {
    summary = { answered: 0, no_answer: 0, unseen: 0, not_delivered: 0 };
    for (const { outcome, n: count } of collectionCounts(ip.db, col.id)) summary[outcome] = count;
  }
  return c.json({
    id: col.id,
    question_id: col.question_id,
    author_id: col.author_id,
    closes_at: rfc3339(col.closes_at),
    closed_at: col.closed_at === null ? null : rfc3339(col.closed_at),
    digest_id: col.digest_id,
    summary,
    respondents,
    next: more ? (page.at(-1)?.principal_id ?? null) : null,
  });
}

/**
 * Close every due collection in every project (each at most once, also after
 * a restart) and post its digest; `wakeSlots` is the inbox limit for the
 * digest's wake. How many closed.
 */
export function closeDue(
  server: ServerDb,
  projects: Projects,
  hub: EventHub,
  now: number,
  wakeSlots: number,
): number {
  let total = 0;
  for (const p of listProjects(server)) {
    const n = closeDueCollections(getProjectDb(projects, p.id), now, 200, wakeSlots).length;
    if (n > 0) notify(hub, p.id);
    total += n;
  }
  return total;
}

/**
 * `GET /v1/projects/{p}/proposals/{id}`: a receipt like a message trace, its
 * sender's, the sending agent's owner's and auditors', bounded by the
 * credential. Anyone else gets `address.not_found`.
 */
export function getProposal(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const id = c.req.param("id") ?? "";
  const missing = () => ApiError.addressNotFound(`proposal ${id}`);
  const pr = proposal(ip.db, id);
  if (pr === null) throw missing();
  const mine = pr.sender_id === ip.me.id;
  const owner = agentOwner(ip.db, pr.sender_id);
  const ownerOfSender = owner !== null && ip.me.account_id === owner.owner_account_id;
  if (!mine && !ownerOfSender && !ip.me.audit) throw missing();
  if (ip.scope !== null) {
    const where = proposalChat(ip.db, pr);
    if (where === null) throw missing();
    const chat = chatBy(ip, where.kind, where.id);
    const receipt = mine && scopeAllows(ip.scope, "post", chat);
    if (!scopeAllows(ip.scope, "read", chat) && !receipt) throw missing();
  }
  return c.json({ proposal: proposalView(pr) });
}
