/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /v1/projects/{p}/messages` (hitmeup-server routes/messages.rs).

import { ApiError, canonicalJson, ulid } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import { a2aRemoteOfDm } from "@hitmeup/store/src/project/a2a-remotes.ts";
import { readyBlob, uploadedBlob } from "@hitmeup/store/src/project/blobs.ts";
import { collectionPage, isRespondent } from "@hitmeup/store/src/project/collections.ts";
import type { Authority } from "@hitmeup/store/src/project/fed-authority.ts";
import { replayed } from "@hitmeup/store/src/project/membership.ts";
import type { Message } from "@hitmeup/store/src/project/message-types.ts";
import {
  type NewAttachment,
  type NewMessage,
  sendMessageOnce,
} from "@hitmeup/store/src/project/messages.ts";
import type { Context } from "hono";
import { authority as answerAuthority, INLINE_MAX } from "../a2a/answer.ts";
import { actor, resolveActor } from "../actor.ts";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { idemKey, opRecord, reply } from "../idem.ts";
import { checkAttachments, mayReadBlob } from "../messaging/attach.ts";
import { parentIn, resolveForSend } from "../messaging/chat.ts";
import { elsewhere, openCrossDm } from "../messaging/propose.ts";
import { checkPost, checkPriority } from "../messaging/rights.ts";
import { mayUpload } from "../messaging/scope.ts";
import { checkStyle } from "../messaging/style.ts";
import { messageWith, settledReply } from "../messaging/view.ts";
import { fanOut, mayCollect, nextHops, notified } from "../messaging/wake.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { COLLECT_MAX_MS, lifetime, SendReq, validate } from "./send-req.ts";

type Json = Record<string, unknown>;

/** Opening a new DM with another project's member asks the peer: that comes with the federation client. */
const openRemote = (alias: string, name: string): Promise<string> =>
  Promise.reject(
    new ApiError(
      "feature.unavailable",
      `Opening a DM with @${alias}/${name} isn't available on this server yet.`,
    ),
  );

/** The message as it is stored once the transaction commits. */
const asStored = (m: NewMessage, seq: number): Message => ({
  id: m.id,
  seq,
  chat_kind: m.chat_kind,
  chat_id: m.chat_id,
  thread_id: m.thread_id,
  reply_to: m.reply_to,
  sender_id: m.sender_id,
  kind: m.kind,
  body: m.body,
  selectors: m.selectors,
  refs: m.refs,
  hops: m.hops,
  priority: m.priority,
  expires_at: m.expires_at,
  deliver_by: m.deliver_by,
  created_at: m.created_at,
  edited_at: null,
  deleted_at: null,
  deleted_by: null,
  session_id: m.session_id,
});

/** Send a message to one chat. */
export async function send(c: Context, st: AppState): Promise<Response> {
  const who = actor(c.req.raw.headers, st);
  let req = await jsonBody(c, SendReq);
  const limits = st.msgLimits;
  const refs = validate(req, limits);
  const ttl = lifetime(req.ttl, "ttl");
  const collect = lifetime(req.collect, "collect");
  if (collect !== null && collect > COLLECT_MAX_MS) throw invalid("`collect` is at most 1d.");
  checkAttachments(req.attachments, limits.attachmentsPerMessage);
  const ip = resolveActor(st, who, c.req.param("p") ?? "");
  // `dm:@alias/name`: the DM with a linked project's member (its thread), only for a valid post by a caller who may DM.
  req = await openCrossDm(ip, req, openRemote);
  const idem = idemKey(c.req.raw.headers, req);
  const now = stNow(st);
  // The credential's ceiling first (a replay never leaks across them).
  const chat = resolveForSend(ip, req.chat, now);
  if (chat.my_role === null || chat.my_role === "sponsor") throw ApiError.addressNotFound(req.chat);
  checkPost(ip, chat);
  // A keyed retry of a send that succeeded: its stored reply, always.
  const endpoint = `POST /v1/projects/${ip.project.id}/messages`;
  const record = (status: number) =>
    idem === null ? null : opRecord(idem, ip.me.id, endpoint, status, "", now);
  const done = record(201);
  const before = done === null ? null : replayed(ip.db, done, now);
  if (before !== null) return reply(before.status, settledReply(ip.db, before.response));
  // A hidden parent is "not found" and never shapes the thread, the hops or who is woken.
  // An A2A answer with no parent replies to the request it answers.
  const replyTo = req.reply_to ?? (req.request === null ? null : req.request.id.toUpperCase());
  const parent = parentIn(ip, chat, replyTo);
  // An answer to an A2A task: checked here, and again in the send. A DM with a remote A2A agent: queued for it.
  let authority: Authority | null = null;
  if (req.request !== null) authority = answerAuthority(ip, req.request);
  else if (chat.kind === "dm") {
    const remote = a2aRemoteOfDm(ip.db, chat.id);
    if (remote !== null) authority = { kind: "a2a_out", remote };
  }
  // An agent's prose: warnings, or (strict, English) a refusal.
  const warnings = checkStyle(ip, req.body, req.lang);
  // Another project's chat: a proposal to its keeper. An A2A answer never is one: its DM is here.
  if (authority === null) {
    const r = elsewhere(ip, chat, req, limits.agentMessagesPer10m, record(202), now);
    if (r !== null) return r;
  }
  checkPriority(ip, req.priority);
  const hops = nextHops(ip.me.kind, parent?.hops ?? null);
  if (hops > limits.maxHops) throw ApiError.maxHops(limits.maxHops);
  const fan = fanOut(ip, chat, req.body, {
    notify: req.notify,
    all: req.wake !== null,
    reply_to_sender: parent?.sender_id ?? null,
    linked_dm: null,
  });
  // A respondent's direct answer to a collecting question doesn't wake the asker; one after the window is late.
  let answer: Json | null = null;
  const col = parent === null ? null : collectionPage(ip.db, parent.id, null, 0);
  if (
    parent !== null &&
    col !== null &&
    col.question_id === parent.id &&
    isRespondent(ip.db, col.id, ip.me.id)
  ) {
    const late = col.closed_at !== null || now >= col.closes_at;
    for (const r of fan.recipients.filter((x) => x.principal_id === col.author_id)) {
      r.attention = "passive";
      r.reason = late ? "late_answer" : "answer";
    }
    answer = { collection: col.id, late };
  }
  if (collect !== null) {
    mayCollect(fan);
    if (!fan.recipients.some((r) => r.attention === "wake")) {
      throw invalid(
        "`collect` needs someone to answer: wake recipients with @name, a role or wake.",
      );
    }
  }
  // A file may be attached by who uploaded it (with a credential that may upload), or who can read a message that has it.
  const files: NewAttachment[] = [];
  const shown: Json[] = [];
  for (const a of req.attachments) {
    const sha = a.sha256.toLowerCase();
    const own = mayUpload(ip.scope) && uploadedBlob(ip.db, sha, ip.me.id);
    const source = own ? null : mayReadBlob(ip, sha);
    if (!own && source === null) throw ApiError.addressNotFound(`attachment ${a.name}`);
    const b = readyBlob(ip.db, sha);
    if (b === null) throw new StoreError({ kind: "blob_gone" });
    shown.push({ name: a.name, sha256: sha, size: b.size, mime: b.mime, expired: false });
    files.push({ name: a.name, sha256: sha, source });
  }
  // Files to a remote A2A agent travel inline: refused here past what a receiver takes.
  if (authority?.kind === "a2a_out") {
    const total = shown.reduce((n, f) => n + Number(f.size), 0);
    if (total > INLINE_MAX) {
      throw invalid(
        `Files to a remote A2A agent go inline: at most ${INLINE_MAX} bytes in all. Send a smaller file, or a link.`,
      );
    }
  }
  const id = ulid();
  const msg: NewMessage = {
    id,
    thread_id: parent?.thread_id ?? id,
    chat_kind: chat.kind,
    chat_id: chat.id,
    reply_to: replyTo,
    sender_id: ip.me.id,
    kind: req.kind ?? "text",
    body: req.body,
    selectors: canonicalJson({ chat: req.chat, notify: req.notify, wake: req.wake }),
    refs,
    hops,
    priority: req.priority ?? "normal",
    deliver_by: null,
    created_at: now,
    session_id: ip.session_id,
    attachments: files,
    expires_at: ttl === null ? null : now + ttl,
    collect_until: collect === null ? null : now + collect,
    remote_targets: fan.remote,
    directory: fan.directory,
    authority,
  };
  const [audience, woken] = notified(ip, fan);
  // The reply is built BEFORE the write, from what is being written; inside it, rendering only fills in the seq.
  const message = messageWith(ip.db, ip.project.id, chat, asStored(msg, 0), fan.mentions);
  message.attachments = shown;
  const out: Json = {
    message,
    recipients: audience,
    quiet: audience - woken.length,
    notified: woken,
  };
  if (warnings.length > 0) out.warnings = warnings;
  if (msg.collect_until !== null) out.collect = { closes_at: rfc3339(msg.collect_until) };
  if (answer !== null) out.answer = answer;
  const withSeq = (seq: number) => canonicalJson({ ...out, message: { ...message, seq } });
  const res = sendMessageOnce(
    ip.db,
    msg,
    fan.mentions,
    fan.recipients,
    {
      fanout: limits.fanout,
      inbox_wake: limits.inboxWake,
      urgent_reserve: limits.inboxUrgentReserve,
      // People are not rate limited; agents and services are.
      sender_rate: ip.me.kind !== "human" ? limits.agentMessagesPer10m : null,
    },
    done,
    withSeq,
  );
  if ("replayed" in res)
    return reply(res.replayed.status, settledReply(ip.db, res.replayed.response));
  notify(st.hub, ip.project.id);
  return reply(201, withSeq(res.done));
}
