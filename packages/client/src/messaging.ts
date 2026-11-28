/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Messages, chats, deliveries and the inbox
// (crates/hitmeup-client/src/messaging.rs). Plain functions over a Client;
// replies are JSON values, null for an empty reply.

import type { Client } from "./client.ts";
import { segment } from "./types.ts";

/** `method` `path` with an optional JSON body and Idempotency-Key; null when empty. */
export async function json(
  c: Client,
  method: string,
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<unknown> {
  const o: { body?: unknown; idempotencyKey?: string } = {};
  if (body !== undefined) o.body = body;
  if (idempotencyKey !== undefined) o.idempotencyKey = idempotencyKey;
  return (await c.call(method, path, o)) ?? null;
}

/** `GET` any API path as JSON. */
export const getJson = (c: Client, path: string) => json(c, "GET", path);

const project = (p: string) => `/v1/projects/${segment(p)}`;
const message = (p: string, id: string) => `${project(p)}/messages/${segment(id)}`;

/** `POST …/messages` (`body` as in the API), with an optional key for safe retries. */
export const send = (c: Client, p: string, body: unknown, idempotencyKey?: string) =>
  json(c, "POST", `${project(p)}/messages`, body, idempotencyKey);

/** Inbox filters (`GET /v1/inbox`). */
export interface InboxQuery {
  /** Include acked deliveries. */
  all?: boolean;
  /** `wake` or `passive`. */
  attention?: string;
  /** One project (id or name). */
  project?: string;
  /** Page size. */
  limit?: number;
  /** The `next` of a previous page. */
  cursor?: string;
  /** Only actionable deliveries (not retired, message live). */
  active?: boolean;
}

/** The caller's inbox. */
export function inbox(c: Client, q: InboxQuery = {}) {
  const params = [`state=${q.all ? "all" : "unacked"}`];
  if (q.attention !== undefined) params.push(`attention=${segment(q.attention)}`);
  if (q.project !== undefined) params.push(`project=${segment(q.project)}`);
  if (q.limit !== undefined) params.push(`limit=${q.limit}`);
  if (q.cursor !== undefined) params.push(`cursor=${segment(q.cursor)}`);
  if (q.active) params.push("active=true");
  return getJson(c, `/v1/inbox?${params.join("&")}`);
}

/** One message. */
export const getMessage = (c: Client, p: string, id: string) => getJson(c, message(p, id));

/** A thread's readable messages. */
export const thread = (c: Client, p: string, id: string) =>
  getJson(c, `${project(p)}/threads/${segment(id)}`);

/** The caller's chats, newest activity first, each with its newest message and `for_you`. */
export const chats = (c: Client, p: string) => getJson(c, `${project(p)}/chats`);

/** A chat's history (`#ops`, `all` or a DM id), newest page. */
export function chat(c: Client, p: string, name: string, before?: number, limit = 50) {
  const path = `${project(p)}/chats/${segment(name)}/messages?limit=${limit}`;
  return getJson(c, before === undefined ? path : `${path}&before=${before}`);
}

/** `read`, `ack` or `take` a delivery. */
export const delivery = (c: Client, p: string, id: string, verb: "read" | "ack" | "take") =>
  json(c, "POST", `${project(p)}/deliveries/${segment(id)}/${verb}`);

/** Edit a message's body (sender only). */
export const edit = (c: Client, p: string, id: string, body: string) =>
  json(c, "PATCH", message(p, id), { body });

/** Delete a message (a tombstone). */
export async function remove(c: Client, p: string, id: string): Promise<void> {
  await json(c, "DELETE", message(p, id));
}

/** Pin or unpin a message. */
export const pin = (c: Client, p: string, id: string, on: boolean) =>
  json(c, on ? "PUT" : "DELETE", `${message(p, id)}/pin`);

/** The result of an `ask --collect`: one page of respondents, after `after`. */
export function collection(c: Client, p: string, id: string, after?: string) {
  const path = `${project(p)}/collections/${segment(id)}`;
  return getJson(c, after === undefined ? path : `${path}?after=${segment(after)}`);
}

/** Per-recipient delivery of a message. */
export const trace = (c: Client, p: string, id: string) => getJson(c, `${message(p, id)}/trace`);

/** A post into another project's chat, as its keeper answered it. */
export const proposal = (c: Client, p: string, id: string) =>
  getJson(c, `${project(p)}/proposals/${segment(id)}`);
