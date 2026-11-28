/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The caller's deliveries (hitmeup-server routes/inbox.rs): `GET /v1/inbox`,
// `POST /v1/projects/{p}/deliveries/{msg}/read`, `/ack` and `/take`. A
// delivery is shown (and can be marked) only while the caller may still read
// its message: leaving a group hides what was received there.

import { ApiError, canonicalJson } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { handA2a } from "@hitmeup/store/src/project/a2a-task-states.ts";
import {
  type Delivery,
  inbox as deliveries,
  markDelivery,
} from "@hitmeup/store/src/project/deliveries.ts";
import { takeDelivery } from "@hitmeup/store/src/project/lease-ops.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import type { Context } from "hono";
import { actor, actorProjects, resolveActorMember } from "../actor.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { canRead, chatOf, readableMessage } from "../messaging/chat.ts";
import { deliveryView, messageView } from "../messaging/view.ts";
import { type AppState, now as stNow } from "../state.ts";
import { inProjectAs, intParam } from "./reading.ts";

/** Per-project paging position: messages with seq below it are still to come; 0 means the project is exhausted. */
type Pages = Record<string, number>;

const encode = (p: Pages) => Buffer.from(canonicalJson(p)).toString("base64url");

function decode(s: string): Pages {
  const bad = () => invalid("`cursor` is not a cursor this server issued.");
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw bad();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw bad();
  const out: Pages = {};
  for (const [k, n] of Object.entries(v)) {
    if (!Number.isSafeInteger(n)) throw bad();
    out[k] = n as number;
  }
  return out;
}

/** One fetched delivery; `view` is null when it is no longer readable (it still advances the cursor). */
interface Item {
  created_at: number;
  project: string;
  seq: number;
  view: Record<string, unknown> | null;
}

/**
 * Up to `limit` items, newest first across projects, taken only from the HEAD
 * of each project's seq-ordered queue, so a per-project cursor never skips anything.
 */
function merge(queues: Map<string, Item[]>, limit: number): Item[] {
  const out: Item[] = [];
  const projects = [...queues.keys()].sort();
  while (out.length < limit) {
    // Newest head; ties go to the smaller project id.
    let best: string | null = null;
    let bestAt = Number.NEGATIVE_INFINITY;
    for (const p of projects) {
      const head = queues.get(p)?.[0];
      if (head !== undefined && head.created_at > bestAt) [best, bestAt] = [p, head.created_at];
    }
    if (best === null) break;
    const i = queues.get(best)?.shift();
    if (i !== undefined) out.push(i);
  }
  return out;
}

function choice(v: string | undefined, values: readonly string[], why: string): string | undefined {
  if (v !== undefined && !values.includes(v)) throw invalid(why);
  return v;
}

/**
 * `GET /v1/inbox?state=unacked|all&attention=wake|passive&active=true&project=<p>&limit=&cursor=`:
 * deliveries across the caller's projects, newest first; `next` continues every project.
 */
export function inbox(c: Context, st: AppState): Response {
  const who = actor(c.req.raw.headers, st);
  const unacked =
    (choice(c.req.query("state"), ["unacked", "all"], "`state` is unacked or all.") ??
      "unacked") === "unacked";
  const attention =
    choice(c.req.query("attention"), ["wake", "passive"], "`attention` is wake or passive.") ??
    null;
  const active = choice(c.req.query("active"), ["true", "false"], "`active` is true or false.");
  // `active=true`: only actionable deliveries, so retired or expired history never fills a page.
  const activeAt = active === "true" ? stNow(st) : null;
  const limit = Math.min(200, Math.max(1, intParam(c.req.query("limit")) ?? 50));
  const cursor = c.req.query("cursor");
  const pages: Pages = cursor === undefined ? {} : decode(cursor);
  const only = c.req.query("project") ?? null;
  const queues = new Map<string, Item[]>();
  const fetched = new Map<string, number>();
  for (const id of actorProjects(st, who)) {
    const ip = resolveActorMember(st, who, id);
    if (ip === null) continue;
    if (
      only !== null &&
      only.toLowerCase() !== ip.project.name.toLowerCase() &&
      only !== ip.project.id
    )
      continue;
    const pid = ip.project.id;
    // A project not in the cursor starts from its newest delivery.
    const before = pages[pid];
    if (before === 0) continue;
    const ds = deliveries(ip.db, ip.me.id, {
      unacked,
      attention,
      limit,
      before: before ?? null,
      active_at: activeAt,
    });
    fetched.set(pid, ds.length);
    const queue: Item[] = [];
    for (const d of ds) {
      const msg = message(ip.db, d.message_id);
      if (msg === null) continue;
      const chat = chatOf(ip, msg);
      let view: Record<string, unknown> | null = null;
      if (canRead(ip, chat, msg)) {
        view = deliveryView(d, messageView(ip.db, pid, chat, msg));
        // Gone by retention (cleaned up or not): history, never work.
        if (msg.deleted_at !== null && d.retired === null) view.retired = "expired";
      }
      queue.push({ created_at: msg.created_at, project: pid, seq: msg.seq, view });
    }
    queues.set(pid, queue);
  }
  const items = merge(queues, limit);
  // Advance each project past what this page consumed.
  const taken = new Map<string, [number, number]>();
  for (const i of items) {
    const [n, low] = taken.get(i.project) ?? [0, Number.MAX_SAFE_INTEGER];
    taken.set(i.project, [n + 1, Math.min(low, i.seq)]);
  }
  for (const [pid, n] of fetched) {
    const [count, low] = taken.get(pid) ?? [0, 0];
    // Less than a full page, all of it consumed: nothing older.
    if (count === n && n < limit) pages[pid] = 0;
    else if (count > 0) pages[pid] = low;
  }
  const more = [...fetched.keys()].some((p) => pages[p] !== 0);
  return c.json({
    items: items.flatMap((i) => (i.view === null ? [] : [i.view])),
    next: more ? encode(pages) : null,
  });
}

type Act = "read" | "acked" | "take";

function mark(c: Context, st: AppState, act: Act): Response {
  const ip = inProjectAs(c, st);
  const msg = c.req.param("msg") ?? "";
  const now = stNow(st);
  const gone = () => ApiError.addressNotFound(`your delivery of ${msg}`);
  // No marking what can no longer be read; only "not found / not readable" becomes the delivery's not-found.
  try {
    readableMessage(ip, msg);
  } catch (e) {
    if (e instanceof ApiError && e.code === "address.not_found") throw gone();
    throw e;
  }
  // Reading, taking or acking an A2A request hands it to the agent (a canceled one is gone).
  if (!handA2a(ip.db, msg, now)) throw gone();
  const session = ip.session_id;
  let d: Delivery;
  try {
    if (act !== "take") d = markDelivery(ip.db, msg, ip.me.id, act, session, now);
    else if (session === null) {
      throw ApiError.scopeForbidden().withHint(
        "Only agent sessions take deliveries; people and services read and ack.",
      );
    } else d = takeDelivery(ip.db, msg, ip.me.id, session, now);
  } catch (e) {
    if (isKind(e, "not_found")) throw gone();
    throw e;
  }
  notify(st.hub, ip.project.id);
  return c.json({
    message_id: d.message_id,
    state: d.state,
    taken_by: d.taken_by,
    handled_by: d.handled_by,
    retired: d.retired,
  });
}

/** Mark a delivery read (never takes it). */
export const read = (c: Context, st: AppState) => mark(c, st, "read");

/** Acknowledge a delivery (implies read; from an agent session, takes it). */
export const ack = (c: Context, st: AppState) => mark(c, st, "acked");

/** `POST …/deliveries/{msg}/take`: an agent session takes (or renews) the delivery lease. */
export const take = (c: Context, st: AppState) => mark(c, st, "take");
