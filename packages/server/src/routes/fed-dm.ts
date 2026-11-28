/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// DMs across a link, the receiving side (hitmeup-server routes/fed_dm.rs and
// fed_dm_submit.rs), each call signed with the key pinned for an active link
// that allows DMs, each answer signed for that very request:
// - `dms/resolve` `{from, to}`: this project's member by name (a person or
//   an agent);
// - `dms/{thread}/deliver` `{from, link, to, member, pos, entry}`: the
//   authority's change to its DM `thread` (recorded here on its first copy,
//   for our member `to`);
// - `dms/{thread}/submit` `{from, link, op_id, sender, kind, body, priority,
//   reply_to}`: at the authority, the other member's post into this
//   project's DM `thread`; the op id is the idempotency key.

import { ApiError, canonicalJson } from "@hitmeup/proto";
import { fedDm, fedDmOf, recordFedDm } from "@hitmeup/store/src/project/fed-dm.ts";
import { applyDmCopy } from "@hitmeup/store/src/project/fed-dm-copy.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { activeLink, type Link } from "@hitmeup/store/src/project/links.ts";
import { principal, principalByName } from "@hitmeup/store/src/project/principals.ts";
import { remotePrincipal } from "@hitmeup/store/src/project/proposals.ts";
import { type Project, project as projectById } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { invalid } from "../errors.ts";
import { acceptPost, ids, type Outcome, parse } from "../fed/accept-post.ts";
import { signedAnswer } from "../fed/answers.ts";
import { canonicalId } from "../fed/keys.ts";
import { parseKeys } from "../fed/link-code.ts";
import { check } from "../fed/net.ts";
import { notify } from "../hub.ts";
import { getProjectDb } from "../projects.ts";
import { type AppState, now } from "../state.ts";
import { signedBody } from "./fed.ts";

type Json = Record<string, unknown>;

const notFound = (what: string) => ApiError.addressNotFound(what);

/** A verified call: its JSON, the project, its database, the caller's active link (DMs allowed) and what the request carried. */
async function verified(c: Context, st: AppState) {
  const { raw, v, path } = await signedBody(c);
  const peer = typeof v.from === "string" && canonicalId(v.from) ? v.from : null;
  if (peer === null) throw invalid("`from` is the calling project's id.");
  const project = projectById(st.db, c.req.param("p") ?? "");
  if (project === null) throw notFound("project");
  const db = getProjectDb(st.projects, project.id);
  const link = activeLink(db, peer);
  if (link === null || !link.allow_dm) throw notFound("a link that allows DMs");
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
  return { v, project, db, link, ver };
}

/** This project's member `key` (a name, or an id) that may be DMed: a person or an agent, active. */
function dmMember(db: ProjectDb, key: string, byId: boolean) {
  const p = byId ? principal(db, key) : principalByName(db, key);
  return p !== null && p.removed_at === null && (p.kind === "human" || p.kind === "agent")
    ? p
    : null;
}

/** `POST /fed/v1/{p}/dms/resolve`. */
export async function resolve(c: Context, st: AppState): Promise<Response> {
  const { v, project, db, link, ver } = await verified(c, st);
  const name = typeof v.to === "string" ? v.to : "";
  const m = dmMember(db, name, false);
  if (m === null) throw notFound(`@${name}`);
  return c.json(
    signedAnswer(
      db,
      ver,
      { project_id: project.id, link_id: link.id, principal_id: m.id, name: m.name },
      now(st),
    ),
  );
}

/** `POST /fed/v1/{p}/dms/{t}/deliver`. */
export async function deliver(c: Context, st: AppState): Promise<Response> {
  const thread = c.req.param("t") ?? "";
  if (!canonicalId(thread)) throw notFound("DM");
  const { v, project, db, link, ver } = await verified(c, st);
  // Only the link instance it was queued for takes it; entries apply in their authority's order (`pos`).
  if (v.link !== link.id) throw notFound("link");
  const pos = v.pos;
  if (typeof pos !== "number" || !Number.isInteger(pos) || pos <= 0)
    throw invalid("`pos` is the entry's position.");
  const t = now(st);
  const peer = link.peer_project_id;
  // First copy of a DM the peer opened: recorded for our member `to`.
  if (fedDmOf(db, peer, thread) === null) {
    const member = dmMember(db, typeof v.to === "string" ? v.to : "", true);
    if (member === null) throw notFound("the DM's member here");
    const them = (v.member ?? {}) as Json;
    const id = typeof them.id === "string" && canonicalId(them.id) ? them.id : "";
    const name = typeof them.name === "string" ? them.name : "";
    if (id === "" || name === "") throw invalid("`member` is the DM's member there.");
    recordFedDm(db, link.id, member.id, { id, name }, { project: peer, thread }, t);
  }
  const entry = (v.entry ?? null) as Json | null;
  const limits = {
    inbox_wake: st.msgLimits.inboxWake,
    urgent_reserve: st.msgLimits.inboxUrgentReserve,
  };
  if (applyDmCopy(db, link.id, peer, thread, pos, canonicalJson(entry), limits, t))
    notify(st.hub, db.projectId);
  const inner = ((entry?.message ?? null) as Json | null)?.id;
  const message = inner === undefined || inner === null ? (entry?.message_id ?? null) : inner;
  return c.json(
    signedAnswer(
      db,
      ver,
      {
        project_id: project.id,
        link_id: link.id,
        thread,
        message_id: message,
        kind: entry?.kind ?? null,
      },
      t,
    ),
  );
}

/** Post the submission `v` into DM `thread`: its message id, or why it is refused for good. */
function submitted(
  st: AppState,
  project: Project,
  db: ProjectDb,
  link: Link,
  thread: string,
  v: Json,
  t: number,
): Outcome {
  if (v.link !== link.id) throw notFound("link");
  const pair = ids(v);
  const dm = fedDm(db, thread);
  const member =
    dm !== null && dm.authority_project_id === db.projectId && dm.link_id === link.id
      ? dm.remote_member
      : null;
  if (member === null) return { refused: "this project keeps no such DM over this link" };
  if (remotePrincipal(db, link.peer_project_id, pair[1]) !== member) {
    return { refused: "the sender is not this DM's member" };
  }
  const req = parse(v, pair, st.msgLimits);
  if (typeof req === "string") return { refused: req };
  // A person, an agent or service, or not said.
  let human: boolean | null = null;
  if (v.sender_kind === "human") human = true;
  else if (v.sender_kind === "agent" || v.sender_kind === "service") human = false;
  return acceptPost(
    st,
    project,
    db,
    {
      chat_kind: "dm",
      chat_id: thread,
      link_id: link.id,
      member,
      linked_dm: { human, addressed: v.addressed === true },
      authority: { kind: "dm", link_id: link.id, keeper: db.projectId, op: req.op_id },
    },
    req,
    t,
  );
}

/** `POST /fed/v1/{p}/dms/{t}/submit`. */
export async function submit(c: Context, st: AppState): Promise<Response> {
  const thread = c.req.param("t") ?? "";
  const { v, project, db, link, ver } = await verified(c, st);
  const t = now(st);
  const outcome = submitted(st, project, db, link, thread, v, t);
  const answer: Json = {
    project_id: project.id,
    group_id: thread,
    link_id: link.id,
    op_id: v.op_id ?? null,
  };
  if ("ok" in outcome) {
    answer.status = "accepted";
    answer.message_id = outcome.ok;
    answer.gseq = 0;
  } else {
    answer.status = "refused";
    answer.reason = outcome.refused;
  }
  return c.json(signedAnswer(db, ver, answer, t));
}
