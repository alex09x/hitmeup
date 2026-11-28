/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Posting into a chat another project keeps (hitmeup-server
// messaging/propose.rs): a member's post into a replica group is a PROPOSAL
// to its owner, sent by the puller; a post into a DM the other project keeps
// is a submission to it. The reply is 202 with the proposal; `GET
// /v1/projects/{p}/proposals/{id}` follows it.

import { ApiError, canonicalJson, parseMentions, ulid } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import type { OpRecord } from "@hitmeup/store/src/ops.ts";
import { fedDm, fedDmWith, submitToDm } from "@hitmeup/store/src/project/fed-dm.ts";
import { replicaSeatGrant } from "@hitmeup/store/src/project/group-directory.ts";
import { activeLink, activeLinkBy } from "@hitmeup/store/src/project/links.ts";
import {
  type Origin,
  type Proposal,
  type Queued,
  propose as queue,
} from "@hitmeup/store/src/project/proposals.ts";
import { replicaOf } from "@hitmeup/store/src/project/replica.ts";
import { invalid } from "../errors.ts";
import { reply } from "../idem.ts";
import type { InProject } from "../projects.ts";
import type { SendReq } from "../routes/send-req.ts";
import { rfc3339 } from "../secret.ts";
import type { Chat } from "./chat.ts";
import { checkPost } from "./rights.ts";

/** A proposal as shown. */
export const proposalView = (p: Proposal) => ({
  id: p.op_id,
  status: p.status,
  message_id: p.message_id,
  reason: p.reason,
  owner: p.owner_project_id,
  group: p.group_id,
  attempts: p.attempts,
  created_at: rfc3339(p.created_at),
  last_error: p.last_error,
});

const render = (p: Proposal) => canonicalJson({ proposal: proposalView(p) });

/** The 202 reply: the new proposal, or the stored reply of a keyed retry. */
function queued(q: Queued): Response {
  if ("new" in q) return reply(202, render(q.new));
  return reply(q.replayed.status, q.replayed.response);
}

const unavailable = (why: string, hint: string) =>
  new ApiError("feature.unavailable", why).withHint(hint);

/** `(alias, name)` of a DM spec to one member of another project (`dm:@alias/name`), unless the alias is this project's own name. */
export function crossSpec(spec: string, own: string): [string, string] | null {
  if (!spec.startsWith("dm:@")) return null;
  const rest = spec.slice(4);
  const at = rest.indexOf("/");
  if (at < 0) return null;
  const [alias, name] = [rest.slice(0, at), rest.slice(at + 1)];
  if (
    alias === "" ||
    name === "" ||
    /[,@/]/.test(name) ||
    alias.toLowerCase() === own.toLowerCase()
  )
    return null;
  return [alias, name];
}

/** Whether `body` names `@alias/name` explicitly. */
export const addressed = (body: string, alias: string, name: string) =>
  parseMentions(body).some(
    (m) =>
      m.kind === "principal" &&
      m.project !== null &&
      m.project.toLowerCase() === alias.toLowerCase() &&
      m.name.toLowerCase() === name.toLowerCase(),
  );

/**
 * `dm:@alias/name` (one member of a linked project) becomes the DM's thread
 * id. Nothing leaves this server for a post that would be refused anyway:
 * the caller's right to DM and what it carries are checked first. A DM
 * opened before is found here; opening a new one asks the peer to resolve
 * the name (`open`, the federation client).
 */
export async function openCrossDm(
  ip: InProject,
  req: SendReq,
  open: (alias: string, name: string) => Promise<string>,
): Promise<SendReq> {
  if (!(req.chat.startsWith("dm:@") && req.chat.includes("/"))) return req;
  const spec = crossSpec(req.chat, ip.project.name);
  if (spec === null) return req;
  const dm: Chat = {
    kind: "dm",
    id: "",
    name: "dm",
    builtin: false,
    members: [ip.me],
    my_role: "member",
  };
  checkPost(ip, dm);
  crossDmFields(req);
  const [alias, name] = spec;
  const link = activeLinkBy(ip.db, alias);
  if (link === null) throw ApiError.addressNotFound(`@${alias}/${name}`);
  if (!link.allow_dm) {
    throw new ApiError(
      "feature.unavailable",
      "DMs aren't allowed over this link (both projects must allow them).",
    );
  }
  const found = fedDmWith(ip.db, link.id, ip.me.id, name);
  return { ...req, chat: found !== null ? found.thread_id : await open(alias, name) };
}

/** What a DM with another project's member can't carry: files, references, collecting. Refused, never dropped. */
export function crossDmFields(req: SendReq): void {
  if (req.collect !== null || req.attachments.length > 0 || req.refs !== null) {
    throw unavailable(
      "A DM with another project's member carries text, a reply and a lifetime only.",
      "Leave out files, refs and collect here.",
    );
  }
}

/**
 * Refuse a change of a message in `chat` that would differ from the other
 * copies: an edit or deletion where another project keeps the chat, and an
 * `edit` in a DM with another project's member kept here.
 */
export function changedHere(ip: InProject, chat: Chat, edit: boolean): void {
  let elsewhere = false;
  let crossDm = false;
  if (chat.kind === "group") elsewhere = replicaOf(ip.db, chat.id) !== null;
  else {
    const d = fedDm(ip.db, chat.id);
    if (d !== null) [elsewhere, crossDm] = [d.authority_project_id !== ip.project.id, true];
  }
  let why: string | null = null;
  if (elsewhere)
    why = "This message is kept by another project: it can't be edited or deleted here.";
  else if (edit && crossDm)
    why = "An edit isn't copied to the other project of this DM: it can't be edited.";
  if (why !== null) throw unavailable(why, "Post a correction as a reply instead.");
}

/** What a post into another project's chat carries: text, kind, priority and a reply; the priority. */
function checked(req: SendReq): string {
  const unsupported =
    req.notify !== null ||
    req.wake !== null ||
    req.ttl !== null ||
    req.collect !== null ||
    req.attachments.length > 0 ||
    req.refs !== null;
  if (unsupported) {
    throw unavailable(
      "A post into another project's chat carries text and a reply only.",
      "Leave out notify, wake, ttl, collect, refs and attachments here.",
    );
  }
  const priority = req.priority ?? "normal";
  if (priority === "urgent") throw invalid("A post into another project's chat is normal or low.");
  return priority;
}

/** Queue `req` (a post into DM `chat` kept by the other project) as a submission to its authority. */
function submit(
  ip: InProject,
  chat: Chat,
  req: SendReq,
  origin: Origin,
  op: OpRecord | null,
  now: number,
): Response {
  const priority = checked(req);
  const dm = fedDm(ip.db, chat.id);
  if (dm === null) throw new StoreError({ kind: "not_found" });
  const link = activeLink(ip.db, dm.peer_project_id);
  if (link === null || link.id !== dm.link_id || !link.allow_dm)
    throw new StoreError({ kind: "not_found" });
  const opId = ulid();
  const request = canonicalJson({
    op_id: opId,
    sender: ip.me.id,
    kind: req.kind ?? "text",
    body: req.body,
    priority,
    reply_to: req.reply_to,
    sender_kind: ip.me.kind,
    addressed: addressed(req.body, link.alias, dm.remote_name),
  });
  return queued(submitToDm(ip.db, opId, chat.id, origin, request, now, op, render));
}

/** Queue `req` (a post into replica `chat` by `ip.me`) as a proposal bound to the seat the owner granted. */
function proposeInto(
  ip: InProject,
  chat: Chat,
  req: SendReq,
  origin: Origin,
  op: OpRecord | null,
  now: number,
): Response {
  const priority = checked(req);
  const grant = replicaSeatGrant(ip.db, chat.id, ip.me.id);
  if (grant === null) {
    throw ApiError.scopeForbidden().withHint(
      "Your seat in this group isn't granted (or approved) by its owner yet.",
    );
  }
  const opId = ulid();
  const request = canonicalJson({
    op_id: opId,
    sender: ip.me.id,
    grant_epoch: grant,
    kind: req.kind ?? "text",
    body: req.body,
    priority,
    reply_to: req.reply_to,
  });
  return queued(queue(ip.db, opId, chat.id, origin, request, now, op, render));
}

/**
 * A post into a chat this project doesn't keep, as a proposal or a submission
 * to the one that does; null for a chat kept here. The caller has checked
 * the post as for a local send.
 */
export function elsewhere(
  ip: InProject,
  chat: Chat,
  req: SendReq,
  rate: number,
  op: OpRecord | null,
  now: number,
): Response | null {
  const origin: Origin = {
    sender: ip.me.id,
    session: ip.session_id,
    reply_to: req.reply_to,
    rate: ip.me.kind !== "human" ? rate : null,
  };
  if (chat.kind === "group" && replicaOf(ip.db, chat.id) !== null)
    return proposeInto(ip, chat, req, origin, op, now);
  if (chat.kind === "dm") {
    const dm = fedDm(ip.db, chat.id);
    if (dm !== null) {
      if (dm.authority_project_id !== ip.project.id) return submit(ip, chat, req, origin, op, now);
      // Kept here and copied to the other project: only what a copy carries.
      crossDmFields(req);
    }
  }
  return null;
}
