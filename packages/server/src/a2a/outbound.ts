/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outbound A2A worker (hitmeup-server a2a/outbound.rs). Every second, in
// every project, the due outbox entries:
// - `queued`: the request is frozen before its first send and every try
//   sends exactly that: SendMessage with our message id as the remote's
//   idempotency key, `returnImmediately`, hops in `metadata["hitmeup.hops"]`,
//   files inline. A deleted message is not sent; a file no longer kept fails
//   it.
// - `accepted`: GetTask, until the task is terminal; polls back off from 2 s
//   to a minute.
// - Just before SendMessage the entry must still be open and its remote live
//   (a revoke during preparation sends nothing).
// - An answer must be this request's: the expected task and context (a poll:
//   exactly the context the task was accepted in), and so must every message
//   in it, else nothing of it is delivered. Agent messages are imported as
//   they come (`msg:<id>`); artifacts once the task is terminal.
// - A retryable failure waits (the remote's Retry-After, else 2^n s up to
//   five minutes); a permanent one, or no success for a day, fails the entry
//   with its notice kept in the same write, delivered until it is.

import type { OutEntry } from "@hitmeup/store/src/project/a2a-outbox.ts";
import {
  a2aOut,
  a2aOutAccepted,
  a2aOutDue,
  a2aOutFinish,
  a2aOutNoticed,
  a2aOutNoticeLater,
  a2aOutRetry,
} from "@hitmeup/store/src/project/a2a-outbox-state.ts";
import { type A2aRemote, a2aRemote } from "@hitmeup/store/src/project/a2a-remotes.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import { getProjectDb } from "../projects.ts";
import { type AppState, now } from "../state.ts";
import { importAnswer, notice } from "./outbound-import.ts";
import { frozen, params } from "./outbound-request.ts";
import { call, type Failed, isFailed } from "./remote-call.ts";

type Json = Record<string, unknown>;

/** How often the worker runs. */
export const A2A_MS = 1000;
/** Entries taken per project per round. */
const BATCH = 20;
/** The longest wait between two polls of an open remote task. */
const FOLLOW_MAX_S = 60;
/** The longest wait between two tries of a send. */
const RETRY_MAX_S = 300;
/** A request that found no success for this long fails. */
const GIVE_UP_MS = 24 * 3_600_000;
/** The wait before a notice that could not be delivered is tried again. */
const NOTICE_AGAIN_MS = 60_000;

const STATES: Record<string, string> = {
  TASK_STATE_COMPLETED: "completed",
  TASK_STATE_FAILED: "failed",
  TASK_STATE_CANCELED: "canceled",
  TASK_STATE_REJECTED: "rejected",
};

const obj = (v: unknown): Json =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const backoff = (n: number, maxS: number) => Math.min(2 ** Math.min(n, 10), maxS) * 1000;

/** One round over every project. */
export async function runOnce(st: AppState): Promise<void> {
  let projects: { id: string }[];
  try {
    projects = listProjects(st.db);
  } catch (e) {
    console.warn("A2A outbound: projects not listed:", e);
    return;
  }
  for (const p of projects) {
    let db: ProjectDb;
    let due: OutEntry[];
    try {
      db = getProjectDb(st.projects, p.id);
      due = a2aOutDue(db, BATCH, now(st));
    } catch (e) {
      console.warn(`A2A outbound: outbox of ${p.id} not read:`, e);
      continue;
    }
    for (const e of due) {
      try {
        await step(st, db, e);
      } catch (err) {
        console.warn(`A2A outbound step failed for ${e.message_id}:`, err);
      }
    }
  }
}

async function step(st: AppState, db: ProjectDb, e: OutEntry): Promise<void> {
  if (e.notice !== null) return deliver(st, db, e, e.notice);
  const remote = a2aRemote(db, e.remote_id);
  if (remote === null || remote.revoked_at !== null)
    return fail(st, db, e, "the remote agent was revoked");
  if (e.state === "queued") return send(st, db, e, remote);
  return follow(st, db, e, remote);
}

/** Deliver entry `e`'s notice `text`; tried again later if it can't be. */
async function deliver(st: AppState, db: ProjectDb, e: OutEntry, text: string): Promise<void> {
  try {
    // Delivered, or no one left to tell (the sender is gone).
    await notice(st, db, e, text);
    a2aOutNoticed(db, e.message_id, now(st));
  } catch (err) {
    const t = now(st);
    a2aOutNoticeLater(db, e.message_id, t + NOTICE_AGAIN_MS, t);
    throw err;
  }
}

/** Whether message `m` belongs to the expected task and context (when it names them). */
function belongs(m: Json, task: string | null, context: string | null): boolean {
  const same = (k: string, want: string | null) => {
    const got = str(m[k]);
    return got === null || want === null || got === want;
  };
  return same("taskId", task) && same("contextId", context);
}

/** Send queued entry `e` to `remote`, as read by the step before (public for tests: that snapshot may be stale by the handoff, which rechecks). */
export async function send(
  st: AppState,
  db: ProjectDb,
  e: OutEntry,
  remote: A2aRemote,
): Promise<void> {
  const r = frozen(db, e);
  if (r === null) {
    a2aOutFinish(db, e.message_id, "failed", "the message is gone", null, now(st));
    return;
  }
  const p = params(db, e, r);
  if ("why" in p) return fail(st, db, e, p.why);
  // The handoff: still open, to a remote still live, after preparing (a revoke meanwhile sends nothing).
  if (a2aOut(db, e.message_id)?.state !== "queued") return;
  if (a2aRemote(db, e.remote_id)?.revoked_at !== null)
    return fail(st, db, e, "the remote agent was revoked");
  const task = str(r.taskId);
  const context = str(r.contextId);
  let a: Json;
  try {
    a = obj(await call(st.egress, [remote.endpoint, remote.token], "SendMessage", p.ok, now(st)));
  } catch (f) {
    if (isFailed(f)) return failed(st, db, e, f);
    throw f;
  }
  if (a.task !== undefined) return tasked(st, db, e, remote, obj(a.task), task, context, true);
  if (a.message !== undefined) {
    const m = obj(a.message);
    const id = str(m.messageId) ?? "";
    if (id === "" || !belongs(m, task, context))
      return fail(st, db, e, "the remote answered for another task");
    const done = await importAnswer(st, db, e, m, `msg:${id}`, "text", remote);
    if (done === "fenced") return fenced(st, db, e);
    return finish(st, db, e, "completed", null);
  }
  return fail(st, db, e, "the remote answered neither a task nor a message");
}

async function follow(st: AppState, db: ProjectDb, e: OutEntry, remote: A2aRemote): Promise<void> {
  const task = e.remote_task_id;
  if (task === null) return fail(st, db, e, "the remote task is unknown");
  // Every poll answers in the context the task was accepted in.
  let t: Json;
  try {
    t = obj(
      await call(st.egress, [remote.endpoint, remote.token], "GetTask", { id: task }, now(st)),
    );
  } catch (f) {
    if (isFailed(f)) return failed(st, db, e, f);
    throw f;
  }
  return tasked(st, db, e, remote, t, task, e.remote_context_id, false);
}

/**
 * The remote's task `t` for entry `e`, expected to be `task` in `context`
 * (`first`: the SendMessage answer, whose context is checked when the request
 * named one; a poll's must be exactly the accepted one): import what the
 * agent said, then finish or follow it.
 */
async function tasked(
  st: AppState,
  db: ProjectDb,
  e: OutEntry,
  remote: A2aRemote,
  t: Json,
  task: string | null,
  context: string | null,
  first: boolean,
): Promise<void> {
  const id = str(t.id) ?? "";
  if (id === "") return fail(st, db, e, "the remote task has no id");
  const ctx = str(t.contextId);
  const ctxOk = first ? context === null || context === ctx : ctx === context;
  if ((task !== null && task !== id) || !ctxOk)
    return fail(st, db, e, "the remote answered for another task");
  const status = obj(t.status);
  const state = STATES[str(status.state) ?? ""] ?? "";
  // What the agent said: its messages of this very task and context.
  const said: [string, Json][] = [];
  const history = (Array.isArray(t.history) ? t.history : []).map(obj);
  for (const m of [...history, obj(status.message)]) {
    if (m.role !== "ROLE_AGENT") continue;
    const mid = str(m.messageId) ?? "";
    const key = `msg:${mid}`;
    if (mid !== "" && belongs(m, id, ctx) && !said.some(([k]) => k === key)) said.push([key, m]);
  }
  // Artifacts once the task is terminal: their final snapshot, keyed by the (task, artifact) pair.
  if (state !== "") {
    for (const a of (Array.isArray(t.artifacts) ? t.artifacts : []).map(obj)) {
      const aid = str(a.artifactId) ?? "";
      if (aid !== "") said.push([`artifact:${JSON.stringify([id, aid])}`, a]);
    }
  }
  for (const [key, m] of said) {
    if ((await importAnswer(st, db, e, m, key, "text", remote)) === "fenced")
      return fenced(st, db, e);
  }
  if (state !== "") {
    const quiet =
      state !== "completed" && said.length === 0 ? `A2A: the remote task ended ${state}` : null;
    return finish(st, db, e, state, quiet);
  }
  const at = now(st);
  if (first) {
    a2aOutAccepted(db, e.message_id, id, ctx, at + 2_000, at);
    return;
  }
  const n = e.attempts + 1;
  a2aOutRetry(db, e.message_id, n, at + backoff(n, FOLLOW_MAX_S), "the remote task is open", at);
}

/** An answer to entry `e` was fenced: nothing more of it, and nothing more to wait for. */
function fenced(st: AppState, db: ProjectDb, e: OutEntry): void {
  const why = "the answer could not be delivered: its sender is gone";
  a2aOutFinish(db, e.message_id, "failed", why, null, now(st));
}

async function failed(st: AppState, db: ProjectDb, e: OutEntry, f: Failed): Promise<void> {
  const t = now(st);
  if (!f.retry) return fail(st, db, e, f.why);
  if (t - e.created_at > GIVE_UP_MS) return fail(st, db, e, `no success for a day: ${f.why}`);
  const n = e.attempts + 1;
  a2aOutRetry(db, e.message_id, n, t + (f.after_ms ?? backoff(n, RETRY_MAX_S)), f.why, t);
}

/** End entry `e` as `state`, with `text` for its sender kept in the same write, then delivered (or later, until it is). */
async function finish(
  st: AppState,
  db: ProjectDb,
  e: OutEntry,
  state: string,
  text: string | null,
): Promise<void> {
  const why = state === "failed" ? (text ?? "") : null;
  const moved = a2aOutFinish(db, e.message_id, state, why, text, now(st));
  if (text !== null && moved) await deliver(st, db, e, text);
}

const fail = (st: AppState, db: ProjectDb, e: OutEntry, why: string) =>
  finish(st, db, e, "failed", `A2A: the request failed: ${why}`);
