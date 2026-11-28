/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending the outbox (crates/hitmeup-desktop-core/src/outbox_send.rs): each
// due head of a chat with its own key, the try saved before the request, the
// answer deciding (accepted, proposed, try again, refused for good, or
// uncertain once the key's server memory may be gone), the time read again
// after every answer.

import { type Client, ClientError, messages } from "@hitmeup/client";
import type { Outbox } from "./outbox.ts";
import {
  type Answer,
  AUTO_RETRY_MS,
  type Flushed,
  holds,
  type Sender,
  type State,
  type Try,
} from "./outbox-types.ts";

/** The longest wait this side chooses between two tries (s). */
const BACKOFF_MAX_S = 60;
/** The longest wait a server's `retry_after_s` may ask for (s). */
const AFTER_MAX_S = 3_600;

/** The client as a sender. */
export const clientSender = (c: Client): Sender => ({
  post: (project, request, key) => messages.send(c, project, request, key),
});

/**
 * The delay before the next try after `tries` tries: the server's
 * `retry_after_s` (1 s to an hour) when given, else 2, 4, … 60 s.
 */
export function delayMs(tries: number, afterS?: number | null): number {
  const s =
    afterS === undefined || afterS === null
      ? Math.min(2 ** Math.min(tries, 16), BACKOFF_MAX_S)
      : Math.min(Math.max(afterS, 1), AFTER_MAX_S);
  return s * 1000;
}

function again(tries: number, afterS: number | null | undefined, now: number, why: string): State {
  return {
    state: "waiting",
    attempts: tries,
    next_at: now + delayMs(tries, afterS),
    last_error: why,
  };
}

/** A non-empty `id` at `v[path].id`. */
function idAt(v: unknown, path: string): string | undefined {
  const o = (v as Record<string, unknown> | null)?.[path] as Record<string, unknown> | undefined;
  const id = o?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * A refusal of try number `tries`: final only on the first try (nothing can
 * be on the server under this key yet). After an earlier try that got no
 * answer, the request may have been accepted then (the server checks rights
 * before it looks the key up), so it is uncertain.
 */
function refused(tries: number, now: number, code: string, why: string): State {
  if (tries <= 1) return { state: "failed", code, why };
  return {
    state: "uncertain",
    why: `refused now (${code}: ${why}), but an earlier try may have been accepted`,
    at: now,
    released: false,
  };
}

/** The entry's state after the answer `a` to try number `tries`, at `now`. */
export function outcome(a: Answer, tries: number, now: number): State {
  if (a.ok) {
    const message = idAt(a.value, "message");
    if (message !== undefined) return { state: "sent", message_id: message, at: now };
    const proposal = idAt(a.value, "proposal");
    if (proposal !== undefined) return { state: "proposed", proposal_id: proposal, at: now };
    // Accepted or not: the same key asks again safely.
    return again(tries, null, now, "the answer names no message");
  }
  const e = a.error;
  if (!(e instanceof ClientError)) return again(tries, null, now, String(e));
  const s = e.server;
  if (e.kind === "server" && s !== undefined) {
    if (s.retryable) return again(tries, s.retry_after_s, now, e.message);
    return refused(tries, now, s.code, s.message);
  }
  // Unreachable, or an answer we could not read: the same key again.
  if (e.kind === "transport" || e.kind === "protocol") return again(tries, null, now, e.message);
  return refused(tries, now, e.code, e.message);
}

/**
 * Take the oldest due head of a chat to try at `now`, its try saved first. A
 * head past the key's server memory turns uncertain on the way. An entry
 * that waits, is busy or is uncertain holds the later ones of its chat; a
 * sent, proposed, refused or released one holds nothing. The entries in
 * `skip` are left (they hold their chat): a pass tries each entry once.
 */
export function nextTry(o: Outbox, now: number, skip: readonly string[]): Try | undefined {
  const held = new Set<string>();
  for (let i = 0; i < o.entries().length; i++) {
    const e = o.entries()[i];
    if (e === undefined) break;
    const chat = JSON.stringify([e.project, e.route]);
    if (!holds(e) || held.has(chat)) continue;
    held.add(chat);
    // Uncertain, not released: the chat waits for the person.
    if (e.state.state !== "waiting") continue;
    const { attempts, next_at } = e.state;
    if (next_at > now || o.busy.includes(e.id) || skip.includes(e.id)) continue;
    const next = structuredClone(o.entries()) as (typeof e)[];
    const mine = next[i] as typeof e;
    // The server may have forgotten the key: never again on its own.
    if (e.first_try_at !== null && now - e.first_try_at >= AUTO_RETRY_MS) {
      mine.state = {
        state: "uncertain",
        why: "no answer to trust before the server forgets the request",
        at: now,
        released: false,
      };
      o.commit(next);
      continue;
    }
    // The try is saved before it goes out.
    const tries = attempts + 1;
    mine.first_try_at ??= now;
    mine.state = { state: "waiting", attempts: tries, next_at };
    o.commit(next);
    o.busy.push(e.id);
    return { id: e.id, project: e.project, request: structuredClone(e.request), tries };
  }
  return undefined;
}

/**
 * Settle try `t` with the server's `answer` at `now`: the state it gave the
 * entry. An entry stopped or resent meanwhile keeps its state (undefined),
 * unless the answer says it was accepted.
 */
export function settle(o: Outbox, t: Try, answer: Answer, now: number): State | undefined {
  const at = o.busy.indexOf(t.id);
  if (at >= 0) o.busy.splice(at, 1);
  const state = outcome(answer, t.tries, now);
  const accepted = state.state === "sent" || state.state === "proposed";
  const next = o.changed(t.id, (e) => {
    const inFlight = e.state.state === "waiting" && e.state.attempts === t.tries;
    const known = e.state.state === "sent" || e.state.state === "proposed";
    const take = inFlight || (accepted && !known);
    if (take) e.state = structuredClone(state);
    return take;
  });
  if (next === undefined) return undefined;
  o.commit(next);
  return state;
}

/**
 * Send each chat's due head through `to`, oldest first, reading the time
 * from `clock` (ms) before each decision and after each answer; each entry
 * is tried at most once.
 */
export async function flush(o: Outbox, to: Sender, clock: () => number): Promise<Flushed> {
  const out: Flushed = { sent: 0, proposed: 0, waiting: 0, failed: 0, uncertain: 0 };
  const tried: string[] = [];
  for (let t = nextTry(o, clock(), tried); t !== undefined; t = nextTry(o, clock(), tried)) {
    tried.push(t.id);
    let answer: Answer;
    try {
      answer = { ok: true, value: await to.post(t.project, t.request, t.id) };
    } catch (error) {
      answer = { ok: false, error };
    }
    const s = settle(o, t, answer, clock());
    if (s?.state === "sent") out.sent += 1;
    else if (s?.state === "proposed") out.proposed += 1;
    else if (s?.state === "failed") out.failed += 1;
  }
  for (const e of o.entries()) {
    if (e.state.state === "waiting") out.waiting += 1;
    else if (e.state.state === "uncertain" && !e.state.released) out.uncertain += 1;
  }
  return out;
}
