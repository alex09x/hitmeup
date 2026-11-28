/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Outbound webhooks (group event exports, audited), for project owners and
// admins (hitmeup-server routes/webhooks.rs):
// - `POST /v1/projects/{p}/webhooks` `{name, url, chat: "#ci"}`: the new
//   webhook and its signing secret (shown once); the URL must pass the
//   server's egress policy;
// - `GET /v1/projects/{p}/webhooks`: state and retries, no secrets;
// - `POST /v1/projects/{p}/webhooks/{id}/resume`: active again after a pause
//   or a stop, from where it stopped;
// - `DELETE /v1/projects/{p}/webhooks/{id}`.
// Delivery: ../webhooks/deliver.ts.

import { ApiError, ulid } from "@hitmeup/proto";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import {
  deleteWebhook,
  insertWebhook,
  type Webhook,
  webhook,
  webhookResume,
  webhooks,
} from "@hitmeup/store/src/project/webhooks.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { type Denied, resolve } from "../egress.ts";
import { invalid } from "../errors.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { newSecret, rfc3339 } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { inProjectAs } from "./reading.ts";

const CreateReq = z.object({ name: z.string(), url: z.string(), chat: z.string() });

function admin(ip: InProject): void {
  if (ip.me.kind !== "human" || !isAdmin(ip.me)) {
    throw ApiError.scopeForbidden().withHint("Project owners and admins manage webhooks.");
  }
}

function view(w: Webhook) {
  return {
    id: w.id,
    name: w.name,
    url: w.url,
    chat: { kind: w.chat_kind, id: w.chat_id },
    events: w.events.split(","),
    delivered: w.delivered,
    state: w.state,
    failing: w.attempts > 0,
    attempts: w.attempts,
    last_error: w.last_error,
    failing_since: w.failing_since === null ? null : rfc3339(w.failing_since),
    next_attempt_at: w.attempts > 0 && w.state === "active" ? rfc3339(w.next_at) : null,
    created_at: rfc3339(w.created_at),
  };
}

const missing = (id: string) => ApiError.addressNotFound(`webhook ${id}`);

/** `POST /v1/projects/{p}/webhooks`. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, CreateReq);
  const t = now(st);
  const name = req.name.trim();
  if (name === "" || [...name].length > 64) throw invalid("`name` is 1 to 64 characters.");
  const okUrl =
    (req.url.startsWith("https://") || req.url.startsWith("http://")) && req.url.length <= 2048;
  if (!okUrl) throw invalid("`url` is an http(s) URL.");
  // Where it points is the server owner's call, not the project's.
  try {
    await resolve(st.egress, req.url);
  } catch (e) {
    const d = e as Denied;
    if (d.refused === true) throw invalid(`\`url\`: ${d.why}.`);
  }
  if (!req.chat.startsWith("#")) {
    throw invalid("`chat` is a group, like #ci (DMs never go to webhooks).");
  }
  const groupName = req.chat.slice(1);
  const ip = inProjectAs(c, st);
  admin(ip);
  const g = groupByName(ip.db, groupName);
  if (g === null) throw ApiError.addressNotFound(`group #${groupName}`);
  const secret = newSecret();
  // A creator who may not export is refused by the store (`forbidden`).
  const w = insertWebhook(ip.db, {
    id: ulid(),
    name,
    url: req.url,
    secret,
    chat_kind: "group",
    chat_id: g.id,
    events: "message.created",
    cursor: 0,
    attempts: 0,
    next_at: 0,
    last_error: null,
    delivered: 0,
    created_by: ip.me.id,
    created_at: t,
    state: "active",
    failing_since: null,
  });
  return c.json({ ...view(w), secret });
}

/** `GET /v1/projects/{p}/webhooks`. */
export function list(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  admin(ip);
  return c.json({ items: webhooks(ip.db).map(view) });
}

/** `DELETE /v1/projects/{p}/webhooks/{id}`. */
export function remove(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  admin(ip);
  const id = c.req.param("id") ?? "";
  if (!deleteWebhook(ip.db, id, ip.me.id, now(st))) throw missing(id);
  return c.json({ deleted: id });
}

/** `POST /v1/projects/{p}/webhooks/{id}/resume`. */
export function resume(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  admin(ip);
  const id = c.req.param("id") ?? "";
  if (!webhookResume(ip.db, id, ip.me.id, now(st))) throw missing(id);
  const w = webhook(ip.db, id);
  if (w === null) throw missing(id);
  return c.json(view(w));
}
