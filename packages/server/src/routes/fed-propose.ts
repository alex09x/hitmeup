/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /fed/v1/{owner}/groups/{group}/propose` `{from, link, op_id, sender,
// grant_epoch, kind, body, priority, reply_to}` (hitmeup-server
// routes/fed_propose.rs): a linked project's member posts into a group this
// project shares with it. `link` is this project's id of the link instance
// the proposal was queued over: a request from an earlier instance is not
// taken by the new one. Then accept-post.ts: the same rules and fan-out as a
// local post, the seat under exactly that grant checked again inside the
// send. The answer is signed for that very request: `accepted` with the
// message id and its gseq, or `refused` with why (for good). A passing
// condition (a full inbox, a rate limit) is an error: the replica tries again.

import { ApiError } from "@hitmeup/proto";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import { creationGseq, remotePrincipal } from "@hitmeup/store/src/project/proposals.ts";
import { project as projectById } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { invalid } from "../errors.ts";
import { acceptPost, ids, type Outcome, parse } from "../fed/accept-post.ts";
import { signedAnswer } from "../fed/answers.ts";
import { canonicalId } from "../fed/keys.ts";
import { parseKeys } from "../fed/link-code.ts";
import { check } from "../fed/net.ts";
import { getProjectDb } from "../projects.ts";
import { type AppState, now } from "../state.ts";
import { signedBody } from "./fed.ts";

const field = (v: Record<string, unknown>, k: string) => {
  const s = v[k];
  return typeof s === "string" && canonicalId(s) ? s : null;
};

/** `POST /fed/v1/{p}/groups/{g}/propose`. */
export async function propose(c: Context, st: AppState): Promise<Response> {
  const { raw, v, path } = await signedBody(c);
  const peer = field(v, "from");
  if (peer === null) throw invalid("`from` is the calling project's id.");
  const instance = field(v, "link");
  if (instance === null) throw invalid("`link` is this project's id of the link.");
  const g = c.req.param("g") ?? "";
  if (!canonicalId(g)) throw ApiError.addressNotFound("group");
  const [opId, sender] = ids(v);
  const grant = v.grant_epoch;
  if (typeof grant !== "number" || !Number.isInteger(grant))
    throw invalid("`grant_epoch` is the seat's grant.");
  const project = projectById(st.db, c.req.param("p") ?? "");
  if (project === null) throw ApiError.addressNotFound("project");
  const db = getProjectDb(st.projects, project.id);
  // Only the very link instance it was queued over takes it.
  const link = activeLink(db, peer);
  if (link === null || link.id !== instance) throw ApiError.addressNotFound("link");
  let pinned: [string, Uint8Array][] = [];
  try {
    pinned = parseKeys(JSON.parse(link.peer_keys));
  } catch {
    pinned = [];
  }
  const ver = check(
    st,
    path,
    c.req.raw.headers,
    raw,
    (id) => pinned.find(([k]) => k === id)?.[1] ?? null,
  );
  const t = now(st);
  const member = remotePrincipal(db, peer, sender);
  const req = parse(v, [opId, sender], st.msgLimits);
  let outcome: Outcome;
  if (member === null) outcome = { refused: "the sender holds no seat in this group" };
  else if (typeof req === "string") outcome = { refused: req };
  else {
    outcome = acceptPost(
      st,
      project,
      db,
      {
        chat_kind: "group",
        chat_id: g,
        link_id: link.id,
        member,
        linked_dm: null,
        authority: { kind: "seat", link_id: link.id, grant, op: req.op_id },
      },
      req,
      t,
    );
  }
  const answer: Record<string, unknown> = {
    project_id: project.id,
    group_id: g,
    link_id: link.id,
    op_id: opId,
  };
  if ("ok" in outcome) {
    answer.status = "accepted";
    answer.gseq = creationGseq(db, outcome.ok) ?? 0;
    answer.message_id = outcome.ok;
  } else {
    answer.status = "refused";
    answer.reason = outcome.refused;
  }
  return c.json(signedAnswer(db, ver, answer, t));
}
