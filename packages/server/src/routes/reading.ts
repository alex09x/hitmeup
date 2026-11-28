/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reading messages (hitmeup-server routes/reading.rs): `GET …/messages/{id}`,
// `GET …/threads/{id}`, `GET …/chats/{chat}/messages`. Every path uses the
// one read ACL.

import { ApiError } from "@hitmeup/proto";
import { readableChatPage } from "@hitmeup/store/src/project/chat-list.ts";
import { message, threadMessages } from "@hitmeup/store/src/project/message-reads.ts";
import type { Context } from "hono";
import { actor, resolveActor } from "../actor.ts";
import { canRead, chatOf, readableMessage, resolveForRead } from "../messaging/chat.ts";
import { readFloor } from "../messaging/rights.ts";
import type { InProject } from "../projects.ts";
import type { AppState } from "../state.ts";
import { allowed, forPage, row, scopes } from "./thread-summaries.ts";

/** The caller of `c` in project `{p}`, an agent or a person. */
export const inProjectAs = (c: Context, st: AppState): InProject =>
  resolveActor(st, actor(c.req.raw.headers, st), c.req.param("p") ?? "");

/** An integer query value as Rust's `str::parse::<i64>` reads it; null when it isn't one. */
export function intParam(v: string | undefined): number | null {
  if (v === undefined || !/^[+-]?\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

/** `GET /v1/projects/{p}/messages/{id}`. */
export function get(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const id = c.req.param("id") ?? "";
  const [m, chat] = readableMessage(ip, id);
  if (!allowed(scopes(ip, chat, [m]), m.thread_id)) throw ApiError.addressNotFound(id);
  return c.json(row(ip, chat, m));
}

/** `GET /v1/projects/{p}/threads/{id}`: the messages the caller may read. */
export function thread(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const missing = () => ApiError.addressNotFound("thread");
  const requested = message(ip.db, c.req.param("id") ?? "");
  if (requested === null) throw missing();
  const chat = chatOf(ip, requested);
  const reply = requested.id !== requested.thread_id;
  if (!canRead(ip, chat, null) || (reply && !canRead(ip, chat, requested))) throw missing();
  const root = requested.thread_id;
  const sc = scopes(ip, chat, [requested]);
  if (!allowed(sc, root)) throw missing();
  const items = threadMessages(ip.db, root)
    .filter((m) => m.chat_id === chat.id && m.chat_kind === chat.kind && canRead(ip, chat, m))
    .map((m) => row(ip, chat, m));
  if (items.length === 0) throw missing();
  const summary = forPage(ip, chat, items, sc)[root] ?? null;
  return c.json({ items, thread_summary: summary });
}

/** `GET /v1/projects/{p}/chats/{chat}/messages?before=<seq>&limit=<n>`. */
export function chatMessages(c: Context, st: AppState): Response {
  const limit = Math.min(200, Math.max(1, intParam(c.req.query("limit")) ?? 50));
  const before = intParam(c.req.query("before"));
  const ip = inProjectAs(c, st);
  const key = c.req.param("chat") ?? "";
  const chat = resolveForRead(ip, key);
  if (!canRead(ip, chat, null)) throw ApiError.addressNotFound(key);
  const msgs = readableChatPage(
    ip.db,
    { kind: chat.kind, id: chat.id },
    readFloor(ip, chat),
    before,
    limit,
  );
  const sc = scopes(ip, chat, msgs);
  const items = msgs
    .filter((m) => allowed(sc, m.thread_id) && canRead(ip, chat, m))
    .map((m) => row(ip, chat, m));
  const next = msgs.length === limit && msgs[0] !== undefined ? String(msgs[0].seq) : null;
  return c.json({ items, next, thread_summaries: forPage(ip, chat, items, sc) });
}
