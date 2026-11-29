/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A new project's intake, read on the owner's machine (proto intake.ts).
// The owner: `POST /v1/me/workers/{id}/intakes` `{source}`, `GET …/intakes/{intake}`.
// The machine: `POST /v1/worker/intakes/take` (the oldest waiting, or 204),
// `PUT /v1/worker/intakes/{id}` `{claim, result}` (the take's claim and its result),
// `POST /v1/worker/intakes/{id}/release` `{claim}` (handed back: its worker stopped).
// Only the machine's owner asks and reads; nothing is created from it here
// (the New project form creates the project with what the owner keeps). The
// intakes are kept in memory, for a while: a restart forgets them, which only
// means preparing again.

import { randomBytes } from "node:crypto";
import { ApiError, IntakeResult, IntakeSource, type IntakeView, ulid } from "@hitmeup/proto";
import type { Context } from "hono";
import { z } from "zod";
import { accountCaller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { type AppState, now as stNow } from "../state.ts";
import { owner, signal } from "./agents.ts";
import { live, workerCaller } from "./auth.ts";

/** How long an answer is kept for its reading (ms), and an intake waits to be taken. */
export const INTAKE_TTL_MS = 15 * 60_000;
export const INTAKE_WAIT_MS = 2 * 60 * 60_000;
/**
 * How long a machine has, once it took one, to answer (ms): then it waits again for a pass, and
 * the earlier take's answer is refused (its claim is not the newest). Longer than the machine's
 * clone and agent limits together (2 + 3 minutes), with room for the rest.
 */
export const INTAKE_RUN_MS = 10 * 60_000;
/**
 * The take keys kept per machine, and the machines kept: a key older than these may be taken
 * with again (long after its take's lease and answer have gone).
 */
export const KEYS_PER_MACHINE = 512;
export const KEYED_MACHINES_MAX = 4096;
/** The most intakes kept for one machine. */
export const INTAKES_PER_WORKER = 20;

/** An intake, and the claim of its newest take (only that take may answer). */
type Intake = IntakeView & {
  worker: string;
  account: string;
  /** When it was last asked or answered; when it was asked. */
  at: number;
  asked: number;
  taken: number;
  claim: string;
  /** The machine's key of its newest take (a take sent again with it gets the same claim). */
  key?: string | undefined;
};

const all = new WeakMap<AppState, Map<string, Intake>>();

/**
 * The take keys each machine took with (a key names one take, never a second): its newest few
 * hundred, its own, so no other machine's takes push them out.
 */
const keys = new WeakMap<AppState, Map<string, Set<string>>>();
/** Whether machine `worker` took with `key` already (a look keeps nothing). */
export const tookWith = (st: AppState, worker: string, key: string) =>
  keys.get(st)?.get(worker)?.has(key) === true;
/** Note that machine `worker` took with `key`. */
export function noteKey(st: AppState, worker: string, key: string): void {
  const all = keys.get(st) ?? new Map<string, Set<string>>();
  keys.set(st, all);
  const s = all.get(worker) ?? new Set<string>();
  // The machine moves to the newest end; the machines kept are bounded too (the longest quiet go).
  all.delete(worker);
  all.set(worker, s);
  while (all.size > KEYED_MACHINES_MAX) all.delete(all.keys().next().value as string);
  s.add(key);
  // Oldest first in a Set: the oldest go when it grows past its bound.
  while (s.size > KEYS_PER_MACHINE) s.delete(s.values().next().value as string);
}

function kept(st: AppState): Map<string, Intake> {
  const m = all.get(st) ?? new Map<string, Intake>();
  all.set(st, m);
  const t = stNow(st);
  for (const [id, k] of m) {
    // Taken and never answered (the machine stopped): waits for its next pass again.
    if (k.state === "running" && k.taken + INTAKE_RUN_MS <= t) k.state = "waiting";
    // Answered, a while after: forgotten. Waiting (the machine answers one at a time), longer.
    else if (k.state === "done" && k.at + INTAKE_TTL_MS <= t) m.delete(id);
    // (From when it was asked: taken and dropped again and again, it still ends.)
    else if (k.state === "waiting" && k.asked + INTAKE_WAIT_MS <= t) m.delete(id);
  }
  return m;
}

const view = (k: Intake): IntakeView => ({
  id: k.id,
  source: k.source,
  state: k.state,
  result: k.result,
});

const unknown = () => ApiError.addressNotFound("intake");

/** `POST /v1/me/workers/{id}/intakes`. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const workerId = c.req.param("id") ?? "";
  owner(st, who, workerId);
  const req = await jsonBody(c, z.strictObject({ source: z.string() }), 4096);
  const source = IntakeSource.safeParse(req.source);
  if (!source.success) throw invalid(source.error.issues[0]?.message ?? "invalid repository");
  // Checked again now: the sign-in or the machine may have gone while the body came.
  owner(st, who, workerId);
  const m = kept(st);
  // Only the ones still to answer count: an answered one is kept for its reading only.
  const ofWorker = [...m.values()].filter((k) => k.worker === workerId);
  if (ofWorker.filter((k) => k.state !== "done").length >= INTAKES_PER_WORKER)
    throw ApiError.rateLimited(60);
  // Answers kept: at most as many again, the oldest going first.
  const answered = ofWorker.filter((k) => k.state === "done").sort((a, b) => a.at - b.at);
  for (const k of answered.slice(0, Math.max(0, answered.length - INTAKES_PER_WORKER + 1)))
    m.delete(k.id);
  const t = stNow(st);
  const k: Intake = {
    id: ulid(t),
    source: source.data,
    state: "waiting",
    result: null,
    worker: workerId,
    account: who.account_id,
    at: t,
    asked: t,
    taken: 0,
    claim: "",
  };
  m.set(k.id, k);
  // The machine is told at once (its next pass also takes it).
  notify(st.hub, signal(who.account_id));
  return c.json(view(k), 201);
}

/** `GET /v1/me/workers/{id}/intakes/{intake}`. */
export function one(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const workerId = c.req.param("id") ?? "";
  owner(st, who, workerId);
  const k = kept(st).get(c.req.param("intake") ?? "");
  if (k === undefined || k.worker !== workerId || k.account !== who.account_id) throw unknown();
  return c.json(view(k));
}

/**
 * `POST /v1/worker/intakes/take` `{key?}`. The machine's key for this take: sent again (its reply
 * was lost), the same intake and claim come back, never another take of it.
 */
export async function take(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  // A take with no body at all (the request has none, or says a length of 0) is a take without a
  // key, as before. Any other is read, bounded, as the take's JSON.
  const empty = c.req.raw.body === null || c.req.header("content-length") === "0";
  const req: { key?: string | undefined } = empty
    ? {}
    : await jsonBody(c, z.strictObject({ key: z.string().max(100).optional() }), 4096);
  live(st, who);
  const mine = [...kept(st).values()].filter(
    (k) => k.worker === who.worker_id && k.account === who.account_id,
  );
  if (req.key !== undefined) {
    const again = mine.find((k) => k.key === req.key);
    if (again?.state === "running")
      return c.json({ id: again.id, claim: again.claim, source: again.source });
    // A key this machine took with already (its take ended since): never a new take under it.
    if (again !== undefined || tookWith(st, who.worker_id, req.key)) return c.body(null, 204);
  }
  // The key is spent whatever comes of it: a delayed request under it (its retry answered first,
  // empty or not) never takes an intake the machine no longer waits for.
  if (req.key !== undefined) noteKey(st, who.worker_id, req.key);
  const next = mine.find((k) => k.state === "waiting");
  if (next === undefined) return c.body(null, 204);
  next.state = "running";
  next.taken = stNow(st);
  next.claim = randomBytes(16).toString("hex");
  next.key = req.key;
  return c.json({ id: next.id, claim: next.claim, source: next.source });
}

/** `POST /v1/worker/intakes/{id}/release` `{claim}`: the take handed back (its worker stopped). */
export async function release(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const req = await jsonBody(c, z.strictObject({ claim: z.string() }), 4096);
  live(st, who);
  const k = kept(st).get(c.req.param("id") ?? "");
  if (k === undefined || k.worker !== who.worker_id) throw unknown();
  // Only the newest take, still running, is handed back: it waits for the next pass.
  if (k.state === "running" && k.claim !== "" && req.claim === k.claim) {
    k.state = "waiting";
    k.claim = "";
  }
  return c.json(view(k));
}

/** `PUT /v1/worker/intakes/{id}`. */
export async function finish(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const req = await jsonBody(
    c,
    z.strictObject({ claim: z.string(), result: z.unknown() }),
    64 * 1024,
  );
  const result = IntakeResult.safeParse(req.result);
  if (!result.success) throw invalid(result.error.issues[0]?.message ?? "invalid intake result");
  live(st, who);
  const k = kept(st).get(c.req.param("id") ?? "");
  if (k === undefined || k.worker !== who.worker_id) throw unknown();
  // The same answer sent again under its claim (its reply was lost on the way): as it was.
  if (k.state === "done" && k.claim !== "" && req.claim === k.claim) return c.json(view(k));
  // Only the newest take answers: one that ran out of time and was taken again does not.
  if (k.state !== "running" || k.claim === "" || req.claim !== k.claim)
    throw new ApiError("work.stale", "This intake is not running on this machine.").withHint(
      "Take the next intake.",
    );
  k.state = "done";
  k.result = result.data;
  // Kept for its reading a while from now.
  k.at = stNow(st);
  notify(st.hub, signal(who.account_id));
  return c.json(view(k));
}
