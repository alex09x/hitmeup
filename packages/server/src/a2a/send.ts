/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `SendMessage` (hitmeup-server a2a/send.rs): the peer's message becomes a
// message of its DM with the agent, through the ordinary send (limits,
// deliveries, wake), with the A2A task and context recorded in the same
// transaction (the `a2a` authority, which also checks the call's very
// credential).
// - A message with a known `taskId` joins that task (open, this peer's and
//   this agent's); without one, a new task. A `contextId` is a thread of the
//   DM, namespaced by the peer and the agent; a new one starts a thread.
// - `messageId` is the peer's idempotency key, ONE namespace per peer, for as
//   long as its task is kept: the same id with the same meaning answers with
//   that task as it is NOW; with another meaning it is refused.
// - The configuration: no push; `historyLength` bounds the answer; unless
//   `returnImmediately`, the endpoint waits for the task to finish.

import { canonicalJson, checkBody, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import type { OpRecord } from "@hitmeup/store/src/ops.ts";
import { A2A_SELECTORS } from "@hitmeup/store/src/project/a2a-task-states.ts";
import {
  a2aContextRoot,
  a2aMessageKey,
  a2aTask,
  terminal,
} from "@hitmeup/store/src/project/a2a-tasks.ts";
import { wakeFrom } from "@hitmeup/store/src/project/agents.ts";
import { replayed } from "@hitmeup/store/src/project/membership.ts";
import { dmThread } from "@hitmeup/store/src/project/message-reads.ts";
import type { Recipient } from "@hitmeup/store/src/project/message-types.ts";
import {
  type NewAttachment,
  type NewMessage,
  sendMessageOnce,
} from "@hitmeup/store/src/project/messages.ts";
import { notify } from "../hub.ts";
import { hash } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { type Call, isRefusal, recheck } from "./auth.ts";
import {
  CodecError,
  errorCode,
  parseSendMessage,
  type SendConfiguration,
  type SendMessageRequest,
} from "./codec.ts";
import { type InFile, parseParts } from "./parts.ts";
import { internal, invalid, RpcError } from "./rpc-error.ts";

/** How long the in-transaction record answers a retry; after it, the durable key of the task does. */
const KEY_TTL_MS = 30 * 86_400_000;
/** The idempotency namespace of a peer's messageIds (all its agents). */
const ENDPOINT = "a2a send";

const reused = (key: string) => invalid(`messageId ${key} was used for another message`);

/** What a send leaves to the endpoint: the task to answer with, the history bound, and whether to wait. */
export interface Sent {
  task_id: string;
  history: number | null;
  wait: boolean;
}

/** The configuration's rules, before anything is written: [history bound, wait]. */
function options(c: SendConfiguration | null): [number | null, boolean] {
  if (c === null) return [null, true];
  if (c.push) {
    throw new RpcError(
      errorCode.PUSH_NOTIFICATION_NOT_SUPPORTED,
      "push notifications are not served: poll with GetTask",
    );
  }
  if (c.history_length !== null && c.history_length < 0)
    throw invalid("historyLength is 0 or more");
  // acceptedOutputModes is a preference: answers are text and files of any type, so no set is refused.
  return [c.history_length, c.return_immediately !== true];
}

/** A checked request not sent before: its files are fetched and stored, then it is committed. */
export interface Fresh {
  req: SendMessageRequest;
  body: string;
  files: InFile[];
  key: string;
  digest: Uint8Array;
  history: number | null;
  wait: boolean;
  hops: number;
}

/** What `prepare` found: an earlier send's task, or a new request. */
export type Prepared = { earlier: Sent } | { fresh: Fresh };

const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The task an earlier request with `key` made, if its meaning was `digest`; another meaning is a reuse. */
function earlier(c: Call, key: string, digest: Uint8Array): string | null {
  const k = a2aMessageKey(c.db, c.caller.peer_id, key);
  if (k === null) return null;
  if (k.digest !== null && same(k.digest, digest)) return k.task_id;
  throw reused(key);
}

/** The task id a stored in-transaction answer names. */
function stored(response: string): string {
  try {
    const v = JSON.parse(response) as { task_id?: unknown };
    if (typeof v.task_id === "string") return v.task_id;
  } catch {}
  throw internal("a stored answer is unreadable");
}

const probe = (c: Call, key: string, digest: Uint8Array, at: number, response = ""): OpRecord => ({
  principal: c.caller.peer_id,
  endpoint: ENDPOINT,
  key,
  digest,
  status: 200,
  response,
  expires_at: at + KEY_TTL_MS,
});

/**
 * The request's hops here: one more than the hops it carries in
 * `metadata["hitmeup.hops"]` (a hitmeup sender's), 0..=`max`; a request
 * without them starts a new chain at 1. Anything else, or past the limit, is
 * refused.
 */
function hopsOf(req: SendMessageRequest, max: number): number {
  const carried = req.message.metadata?.["hitmeup.hops"];
  let n = 0;
  if (carried !== undefined) {
    if (typeof carried !== "number" || !Number.isInteger(carried) || carried < 0 || carried > max) {
      throw invalid(`metadata hitmeup.hops is an integer 0-${max}`);
    }
    n = carried;
  }
  if (n + 1 > max) throw invalid(`the hop limit (${max}) is reached`);
  return n + 1;
}

/** `SendMessage` from the call's peer to `agent`, up to its files: checked, its meaning digested, an earlier send answered. */
export function prepare(st: AppState, c: Call, agent: string, params: unknown): Prepared {
  let req: SendMessageRequest;
  try {
    req = parseSendMessage(params);
  } catch (e) {
    if (e instanceof CodecError) throw invalid(`params: ${e.message}`);
    throw e;
  }
  const [history, wait] = options(req.configuration);
  const sent = (task_id: string): Prepared => ({ earlier: { task_id, history, wait } });
  if (req.message.role !== "user") throw invalid("a request message has role user");
  const parts = parseParts(req.message, st.msgLimits);
  const body = parts.texts.join("\n");
  if (body.trim() === "" && parts.files.length === 0)
    throw invalid("the message has no text or file");
  try {
    checkBody(body, st.msgLimits);
  } catch (e) {
    throw invalid((e as Error).message);
  }
  const key = req.message.message_id;
  if (key === "" || Buffer.byteLength(key) > 128) throw invalid("messageId is 1-128 characters");
  const hops = hopsOf(req, st.msgLimits.maxHops);
  // The meaning of this messageId: the agent, task, context and parts.
  const digest = hash(
    canonicalJson({
      agent,
      task: req.message.task_id,
      context: req.message.context_id,
      parts: parts.meaning,
    }),
  );
  const t = now(st);
  // An earlier send with this key: that task.
  try {
    const before = replayed(c.db, probe(c, key, digest, t), t);
    if (before !== null) return sent(stored(before.response));
  } catch (e) {
    if (isKind(e, "idempotency_key_reused")) throw reused(key);
    if (e instanceof RpcError) throw e;
    throw internal(e);
  }
  const task = earlier(c, key, digest);
  if (task !== null) return sent(task);
  return { fresh: { req, body, files: parts.files, key, digest, history, wait, hops } };
}

/** Commit request `f` with its stored files `files`. */
export function commit(
  st: AppState,
  c: Call,
  agent: string,
  f: Fresh,
  files: NewAttachment[],
): Sent {
  const sent = (task_id: string): Sent => ({ task_id, history: f.history, wait: f.wait });
  const peer = c.caller.peer_id;
  const t = now(st);
  const m = f.req.message;
  // Task and context.
  let taskId: string;
  let newTask: boolean;
  let contextId: string;
  let root: string | null;
  let replyTo: string | null = null;
  if (m.task_id !== null) {
    const task = a2aTask(c.db, peer, agent, m.task_id);
    if (task === null) throw new RpcError(errorCode.TASK_NOT_FOUND, `no task ${m.task_id}`);
    if (terminal(task.state)) {
      throw new RpcError(errorCode.UNSUPPORTED_OPERATION, "the task is finished: start a new one");
    }
    if (m.context_id !== null && m.context_id !== task.context_id)
      throw invalid("the task is in another context");
    root = a2aContextRoot(c.db, peer, agent, task.context_id);
    [taskId, newTask, contextId, replyTo] = [
      task.id,
      false,
      task.context_id,
      task.request_message_id,
    ];
  } else {
    const ctx = m.context_id ?? ulid();
    if (ctx === "" || Buffer.byteLength(ctx) > 128) throw invalid("contextId is 1-128 characters");
    root = a2aContextRoot(c.db, peer, agent, ctx);
    [taskId, newTask, contextId] = [ulid(), true, ctx];
  }
  const id = ulid();
  const thread = dmThread(c.db, [peer, agent], t);
  // The agent is woken unless its own sender policy names others only (a peer matches no local rule).
  const wake = wakeFrom(c.db, agent).length === 0;
  const msg: NewMessage = {
    id,
    thread_id: root ?? id,
    chat_kind: "dm",
    chat_id: thread,
    reply_to: replyTo,
    sender_id: peer,
    kind: "text",
    body: f.body,
    selectors: A2A_SELECTORS,
    refs: null,
    hops: f.hops,
    priority: "normal",
    deliver_by: null,
    created_at: t,
    session_id: null,
    attachments: files,
    expires_at: null,
    collect_until: null,
    remote_targets: [],
    directory: null,
    authority: {
      kind: "a2a",
      post: {
        peer_id: peer,
        agent_id: agent,
        task_id: taskId,
        new_task: newTask,
        context_id: contextId,
        new_context: root === null,
        a2a_message_id: f.key,
        digest: f.digest,
        credential: c.hash,
      },
    },
  };
  const limits = st.msgLimits;
  const reply = canonicalJson({ task_id: taskId });
  const to: Recipient = {
    principal_id: agent,
    attention: wake ? "wake" : "passive",
    reason: wake ? "dm" : null,
  };
  try {
    const res = sendMessageOnce(
      c.db,
      msg,
      [],
      [to],
      {
        fanout: limits.fanout,
        inbox_wake: limits.inboxWake,
        urgent_reserve: limits.inboxUrgentReserve,
        sender_rate: limits.agentMessagesPer10m,
      },
      probe(c, f.key, f.digest, t, reply),
      () => reply,
    );
    if ("replayed" in res) return sent(stored(res.replayed.response));
  } catch (e) {
    // A parallel request with the key committed first: its task, if it meant the same.
    if (isKind(e, "idempotency_key_reused")) {
      const task = earlier(c, f.key, f.digest);
      if (task === null) throw reused(f.key);
      return sent(task);
    }
    // The credential (or its issuer) lost while the send waited: the same refusal as a wrong credential.
    if (isKind(e, "authority_lost")) {
      try {
        recheck(st, c, agent);
      } catch (r) {
        if (isRefusal(r)) throw RpcError.unauthenticated();
      }
      throw invalid((e as { detail?: { message?: string } }).detail?.message ?? String(e));
    }
    if (isKind(e, "rate_limited") || isKind(e, "inbox_full")) {
      throw internal("the agent is busy: retry later with the same messageId");
    }
    throw internal(e);
  }
  notify(st.hub, c.db.projectId);
  return sent(taskId);
}
