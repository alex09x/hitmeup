/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Retention (hitmeup-server routes/retention.rs): `GET`/`PUT
// /v1/projects/{p}/retention` (project admins set it) and `GET`/`PUT
// /v1/projects/{p}/chats/{chat}/retention` (a group's admins, or any
// participant of a DM thread). A chat can only shorten what the project
// allows; `inherit` clears its own value. The cleanup (`run`) deletes what
// expired and expires files.

import { ApiError, formatLifetime, type Lifetime, parseLifetime } from "@hitmeup/proto";
import type { ServerDb } from "@hitmeup/store";
import { isKind, StoreError } from "@hitmeup/store";
import { expireMessage } from "@hitmeup/store/src/project/edits.ts";
import {
  chatRetention,
  effectiveRetention,
  expireAttachments,
  expiredMessages,
  maySetChatNow,
  projectRetention,
  type Retention,
  roleNow,
  updateChatRetention,
  updateProjectRetention,
  wouldExpire,
} from "@hitmeup/store/src/project/retention.ts";
import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { type EventHub, notify } from "../hub.ts";
import { type Chat, canRead, resolveForRead } from "../messaging/chat.ts";
import { getProjectDb, type InProject, isAdmin, type Projects } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { inProjectAs } from "./reading.ts";

/** Each field `30d`, `12h`, `forever`, or (chats) `inherit`; an absent field is left as it is. */
const SetReq = z.object({
  messages: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  attachments: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
});

/** A lifetime field; undefined when absent. */
function parse(field: string, v: string | null): Lifetime | undefined {
  if (v === null) return undefined;
  const l = parseLifetime(v);
  if (l === undefined) throw invalid(`\`${field}\` is a lifetime like 30m, 12h, 90d, or forever.`);
  return l;
}

const shown = (r: Retention) => ({
  messages: formatLifetime(r.messages),
  attachments: formatLifetime(r.attachments),
});

const ownerOrAdmin = (tx: Parameters<typeof roleNow>[0], me: string) => {
  const r = roleNow(tx, me);
  return r !== null && r.kind === "human" && (r.role === "owner" || r.role === "admin");
};

/** `GET /v1/projects/{p}/retention`. */
export const project = (c: Context, st: AppState): Response =>
  c.json(shown(projectRetention(inProjectAs(c, st).db)));

/**
 * `PUT /v1/projects/{p}/retention` (project owners and admins). The current
 * values, the caller's current role and the change are one transaction.
 */
export async function setProject(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, SetReq);
  const change: { messages?: Lifetime; attachments?: Lifetime } = {};
  const m = parse("messages", req.messages);
  const a = parse("attachments", req.attachments);
  if (m !== undefined) change.messages = m;
  if (a !== undefined) change.attachments = a;
  const ip = inProjectAs(c, st);
  try {
    return c.json(shown(updateProjectRetention(ip.db, change, (tx) => ownerOrAdmin(tx, ip.me.id))));
  } catch (e) {
    if (isKind(e, "forbidden")) {
      throw ApiError.scopeForbidden().withHint(
        "Project owners and admins set the project's retention.",
      );
    }
    throw e;
  }
}

function maySet(ip: InProject, c: Chat): boolean {
  if (ip.me.kind !== "human") return false;
  if (c.kind === "dm") return c.my_role !== null;
  if (c.builtin) return isAdmin(ip.me);
  return isAdmin(ip.me) || c.my_role === "admin";
}

/** A chat to show or set retention for: readable by the caller, or one it manages from metadata alone. */
function chatFor(ip: InProject, key: string): Chat {
  const c = resolveForRead(ip, key);
  if (!canRead(ip, c, null) && !maySet(ip, c)) throw ApiError.addressNotFound(key);
  return c;
}

function chatView(ip: InProject, c: Chat, now: number) {
  const own = chatRetention(ip.db, c.kind, c.id);
  const ownOf = (v: number | null) => (v === null ? "inherit" : formatLifetime(v));
  return {
    chat: { kind: c.kind, id: c.id, name: c.name },
    effective: shown(effectiveRetention(ip.db, c.kind, c.id)),
    own: { messages: ownOf(own.messages_ms), attachments: ownOf(own.attachments_ms) },
    project: shown(projectRetention(ip.db)),
    will_remove: wouldExpire(ip.db, c.kind, c.id, now),
  };
}

/** `GET /v1/projects/{p}/chats/{chat}/retention`: effective values, where they come from, what the next cleanup removes. */
export function chat(c: Context, st: AppState): Response {
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  return c.json(chatView(ip, chatFor(ip, c.req.param("chat") ?? ""), now));
}

/** `inherit` clears a chat's own value (null); forever on a chat means the project's, so it clears it too. */
function chatField(field: string, v: string | null): number | null | undefined {
  if (v !== null && v.toLowerCase() === "inherit") return null;
  return parse(field, v);
}

/** `PUT /v1/projects/{p}/chats/{chat}/retention`: shorten only, in one transaction with the caller's right. */
export async function setChat(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, SetReq);
  const now = stNow(st);
  const messages = chatField("messages", req.messages);
  const attachments = chatField("attachments", req.attachments);
  const ip = inProjectAs(c, st);
  const ch = chatFor(ip, c.req.param("chat") ?? "");
  const forbid = () =>
    ApiError.scopeForbidden().withHint(
      "A group's admins (or project admins) set its retention; any participant may shorten a DM thread's.",
    );
  if (!maySet(ip, ch)) throw forbid();
  const change: { messages?: number | null; attachments?: number | null } = {};
  if (messages !== undefined) change.messages = messages;
  if (attachments !== undefined) change.attachments = attachments;
  let tooLong: [string, number] | null = null;
  try {
    updateChatRetention(ip.db, ch.kind, ch.id, change, ip.me.id, now, (tx, proj, own) => {
      if (!maySetChatNow(tx, ip.me.id, ch.kind, ch.id, ch.builtin))
        throw new StoreError({ kind: "forbidden" });
      // Only the values this request supplies: a field left as it was never blocks an unrelated change.
      const fields = [
        ["messages", own.messages_ms, proj.messages, messages !== undefined],
        ["attachments", own.attachments_ms, proj.attachments, attachments !== undefined],
      ] as const;
      for (const [field, v, cap, given] of fields) {
        if (given && v !== null && cap !== null && v > cap) {
          tooLong = [field, cap];
          throw new StoreError({ kind: "forbidden" });
        }
      }
    });
  } catch (e) {
    if (!isKind(e, "forbidden")) throw e;
    const t: [string, number] | null = tooLong;
    if (t === null) throw forbid();
    throw ApiError.scopeForbidden().withHint(
      `A chat can only shorten the project's \`${t[0]}\` retention (${formatLifetime(t[1])}).`,
    );
  }
  return c.json(chatView(ip, ch, now));
}

/**
 * The cleanup, in every project: delete what the retention rule says is gone
 * (each re-checked in its own transaction) and expire files. Bounded
 * batches; how many changed.
 */
export function run(server: ServerDb, projects: Projects, hub: EventHub, now: number): number {
  let total = 0;
  for (const p of listProjects(server)) {
    const db = getProjectDb(projects, p.id);
    let n = expiredMessages(db, now, 500).filter((id) => expireMessage(db, id, now)).length;
    n += expireAttachments(db, now, 1000);
    if (n > 0) notify(hub, p.id);
    total += n;
  }
  return total;
}
