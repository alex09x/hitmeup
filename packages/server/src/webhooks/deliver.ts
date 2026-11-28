/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Delivering outbound webhooks (hitmeup-server webhooks.rs): GROUP EVENT
// EXPORTS. A project admin exports one group's `message.created` events, all
// of them (wake or passive), to a URL; an audited export grant, not a
// delivery channel (no recipient principal, no acks). Each webhook follows
// the event log from its cursor, in order; each event is POSTed as JSON,
// signed at the moment of that attempt (send.ts).
//
// - 2xx: delivered, the cursor moves;
// - 408, 425, 429, 5xx, no answer: retried (the same event first, never
//   skipped), after `Retry-After` or an exponential backoff (up to 10
//   minutes); failing for longer than HORIZON_MS makes it `dead`;
// - 3xx, 401, 403, or an address the policy refuses: `paused` until an
//   admin resumes it;
// - any other 4xx: `dead` until an admin resumes it.
//
// The horizon is checked before an attempt too. The export stops (paused)
// when its creator is no longer an owner or admin, or its server account is
// disabled: checked before EVERY handoff. A message gone by the time it is
// sent is skipped. Each webhook has its own worker: a slow receiver never
// delays another webhook; only webhooks with work take a worker, least
// recently served first.

import { eventsAfter } from "@hitmeup/store/src/project/events.ts";
import { group } from "@hitmeup/store/src/project/groups.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import { shownName } from "@hitmeup/store/src/project/remote-names.ts";
import {
  mayExport,
  type Webhook,
  webhook,
  webhookAdvance,
  webhookFailed,
  webhookStop,
  webhooks,
} from "@hitmeup/store/src/project/webhooks.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import { getProjectDb } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { MAX_BACKOFF_MS, post } from "./send.ts";

/** Events looked at per webhook per run. */
const BATCH = 50;
/** Failing (transiently) for longer than this makes a webhook dead. */
export const HORIZON_MS = 24 * 3_600_000;
/** Deliveries running at once, all webhooks together. */
const MAX_RUNNING = 32;

interface Project {
  id: string;
  name: string;
}

/** The payload for message `id` of `w`'s group, or null if it is gone. */
function payload(db: ProjectDb, project: Project, w: Webhook, id: string) {
  const m = message(db, id);
  if (m === null || m.deleted_at !== null) return null;
  const from = principal(db, m.sender_id);
  return {
    event: "message.created",
    webhook: w.id,
    project: { id: project.id, name: project.name },
    chat: { kind: "group", id: w.chat_id, name: group(db, w.chat_id)?.name ?? "" },
    message: {
      id: m.id,
      seq: m.seq,
      thread: m.thread_id,
      reply_to: m.reply_to,
      from: { name: from === null ? null : shownName(db, from), kind: from?.kind ?? null },
      body: m.body,
      priority: m.priority,
      created_at: rfc3339(m.created_at),
    },
  };
}

/** Whether `w`'s creator may still export: an active human owner or admin whose server account is enabled. */
function creatorMayExport(st: AppState, db: ProjectDb, w: Webhook): boolean {
  if (!mayExport(db, w.created_by)) return false;
  const acc = principal(db, w.created_by)?.account_id ?? null;
  if (acc === null) return false;
  const a = accountById(st.db, acc);
  return a !== null && a.disabled_at === null;
}

const stopped = (why: string) => `${why}; failing for more than 24 hours, stopped`;

/** One run of webhook `id`: up to BATCH events from its cursor; how many were delivered. */
export async function runOne(
  st: AppState,
  db: ProjectDb,
  project: Project,
  id: string,
): Promise<number> {
  const w = webhook(db, id);
  if (w === null) return 0;
  const t = now(st);
  if (w.state !== "active" || w.next_at > t) return 0;
  // Past the horizon: stopped BEFORE another attempt, even if the receiver would answer now.
  if (w.failing_since !== null && t - w.failing_since > HORIZON_MS) {
    webhookStop(db, id, "dead", stopped(w.last_error ?? "failing"));
    return 0;
  }
  const audience = `group:${w.chat_id}`;
  const wanted = w.events.split(",");
  let cursor = w.cursor;
  let sent = 0;
  for (const ev of eventsAfter(db, cursor, BATCH)) {
    const mine = wanted.includes(ev.kind) && ev.audience === audience;
    const body = mine ? payload(db, project, w, ev.object_id) : null;
    if (body === null) {
      // Moved, paused or deleted meanwhile: this run ends.
      if (!webhookAdvance(db, id, cursor, ev.seq, false)) return sent;
      cursor = ev.seq;
      continue;
    }
    if (!creatorMayExport(st, db, w)) {
      webhookStop(
        db,
        id,
        "paused",
        "its creator is no longer an owner or admin of the project (or its account is disabled)",
      );
      return sent;
    }
    const out = await post(st, w, JSON.stringify(body));
    if (out.kind === "delivered") {
      if (!webhookAdvance(db, id, cursor, ev.seq, true)) return sent;
      cursor = ev.seq;
      sent += 1;
      continue;
    }
    let state: "paused" | "dead" | null = null;
    let why = out.why;
    if (out.kind === "retry") {
      const at = now(st);
      // The backoff from the stored attempts (a success in this run reset them), or the receiver's Retry-After.
      const backoff = (attempts: number) =>
        Math.min(out.afterMs ?? 1000 * 2 ** Math.min(Math.max(attempts, 0), 20), MAX_BACKOFF_MS);
      const failing = webhookFailed(db, id, at, backoff, out.why);
      const since = failing?.failing_since ?? null;
      if (since !== null && at - since > HORIZON_MS) {
        state = "dead";
        why = stopped(out.why);
      }
    } else state = out.kind === "pause" ? "paused" : "dead";
    if (state !== null) webhookStop(db, id, state, why);
    console.warn(`webhook ${id}: delivery failed: ${why}`);
    return sent;
  }
  return sent;
}

/** The webhook workers of one server: which run now, and when each was last started. */
interface Runs {
  running: Map<string, Promise<void>>;
  served: Map<string, number>;
  starts: number;
}

const allRuns = new WeakMap<AppState, Runs>();

function runsOf(st: AppState): Runs {
  let r = allRuns.get(st);
  if (r === undefined) {
    r = { running: new Map(), served: new Map(), starts: 0 };
    allRuns.set(st, r);
  }
  return r;
}

/**
 * Start a worker for active webhooks that are due, have WORK (an event after
 * their cursor) and have no worker running, at most MAX_RUNNING at a time;
 * how many were started. The least recently served go first. A worker
 * delivers one run and ends; the next tick starts the next run.
 */
export function deliverDue(st: AppState): number {
  const t = now(st);
  const due: { id: string; db: ProjectDb; project: Project }[] = [];
  for (const p of listProjects(st.db)) {
    let db: ProjectDb;
    try {
      db = getProjectDb(st.projects, p.id);
    } catch {
      continue;
    }
    for (const w of webhooks(db)) {
      if (w.state === "active" && w.next_at <= t && eventsAfter(db, w.cursor, 1).length > 0) {
        due.push({ id: w.id, db, project: { id: p.id, name: p.name } });
      }
    }
  }
  const runs = runsOf(st);
  const waiting = due
    .filter((d) => !runs.running.has(d.id))
    .sort((a, b) => (runs.served.get(a.id) ?? 0) - (runs.served.get(b.id) ?? 0));
  const free = Math.max(MAX_RUNNING - runs.running.size, 0);
  const started = waiting.slice(0, free);
  for (const d of started) {
    runs.starts += 1;
    runs.served.set(d.id, runs.starts);
    const run = runOne(st, d.db, d.project, d.id)
      .then(
        () => undefined,
        (e) => console.warn("webhook run failed:", e),
      )
      .finally(() => runs.running.delete(d.id));
    runs.running.set(d.id, run);
  }
  return started.length;
}

/** Tests: wait until every running webhook worker has ended. */
export async function settled(st: AppState): Promise<void> {
  const runs = runsOf(st);
  while (runs.running.size > 0) await Promise.all(runs.running.values());
}
