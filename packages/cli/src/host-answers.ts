/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The answers of hosted runs that are not settled yet, kept on disk
// (crates/hmu/src/host_answers.rs). One file per message in
// `host/<agent_id>.answers/`, written atomically and owner-only, from the
// moment the run ends until its ack:
// - ran: the answer, its reply as it will be sent, and the full text still
//   to store (`full`);
// - prepared: `full` is stored and attached; the request is final and is
//   sent as it is, with the same key, never another post;
// - sent: the server answered the reply; only the ack is left.
// `tried` (with its time) says a send was started: without an answer the
// server may have taken it, so it is sent again only inside REPLAY_MS.
// `parked` ends all of that until the operator says (`hmu host --answers`).
// A message with a record is settled from it and never run again.

import { closeSync, fsyncSync, openSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import { lock } from "./lock.ts";
import { hostDir } from "./worker-scope.ts";

const Sent = z.object({
  /** Taken as a proposal another project's keeper decides on. */
  proposed: z.boolean(),
  /** Refused for good: its code and text. */
  refused: z.tuple([z.string(), z.string()]).nullable(),
});
export type Sent = z.infer<typeof Sent>;

const Parked = z.object({ code: z.string(), why: z.string() });
export type Parked = z.infer<typeof Parked>;

export const Answer = z.object({
  /** The message it answers (its delivery). */
  id: z.string(),
  /** Who sent that message. */
  from: z.string(),
  /** How long the run took (seconds). */
  secs: z.number().int().min(0),
  /** The run's failure, if it failed. */
  failed: z.string().nullable(),
  /** The reply as it is sent (its attachment added once `full` is stored). */
  request: z.record(z.string(), z.unknown()),
  /** The full answer: stored and attached, kept until the reply is confirmed. */
  full: z.string().nullable(),
  /** Set once the server answered the reply. */
  sent: Sent.nullable(),
  /** A send of the reply was started: the server may have taken it. */
  tried: z.boolean().default(false),
  /** When the first send was started (unix ms); null with `tried`: not known. */
  tried_at: z.number().int().nullable().default(null),
  /** Set when nothing more is done with it until the operator says. */
  parked: Parked.nullable().default(null),
  /** This version's number: a writer that read an older one does not write over a newer. */
  rev: z.number().int().min(0).default(0),
  /** This record's own random mark: one dropped and made again is another record. */
  born: z.number().int().min(0).default(0),
  /** A send in an earlier time of this answer may have been kept. */
  doubt: z.boolean().default(false),
});
export type Answer = z.infer<typeof Answer>;

/** How long after its first send a reply with no answer is sent again: the server remembers a key for 24 h. */
export const REPLAY_MS = 23 * 3_600_000;

/** The code of a reply the operator chose not to send (`--discard`). */
export const DISCARDED = "host.discarded";

/** The reply's idempotency key: one per message, the same on every try. */
export const answerKey = (a: Answer) => `host-${a.id}`;

/** How long the reply may still be sent at `now` (ms). */
export function replayLeft(a: Answer, now: number): number {
  if (!a.tried) return REPLAY_MS;
  if (a.tried_at !== null && a.tried_at <= now) return Math.max(REPLAY_MS - (now - a.tried_at), 0);
  return 0;
}

function dir(configDir: string, agentId: string): string {
  const host = hostDir(configDir, agentId);
  files.createDir(host);
  const d = join(host, `${agentId}.answers`);
  files.createDir(d);
  return d;
}

/**
 * Run `f` as the one writer of this agent's answers on this machine; held
 * only for that step, never across the network.
 */
export async function locked<T>(configDir: string, agentId: string, f: () => T): Promise<T> {
  const d = dir(configDir, agentId);
  using _ = await lock(`${d.slice(0, -".answers".length)}.answers.lock`);
  return f();
}

/** Whether the record on disk is the version `a` was read as (and, without `parked`, not parked). */
function isNow(configDir: string, agentId: string, a: Answer, parked: boolean): boolean {
  const c = get(configDir, agentId, a.id);
  return c !== undefined && c.rev === a.rev && c.born === a.born && (parked || c.parked === null);
}

/** Write `a` over the version it was read as, if that is still the one on disk; whether it was. */
export const replace = (configDir: string, agentId: string, a: Answer, parked: boolean) =>
  locked(configDir, agentId, () => {
    const same = isNow(configDir, agentId, a, parked);
    if (same) putNext(configDir, agentId, a);
    return same;
  });

/** Whether `a` is still this host's, as it read it. */
export const current = (configDir: string, agentId: string, a: Answer) =>
  locked(configDir, agentId, () => isNow(configDir, agentId, a, false));

/** Keep `a` as its next version (as the one writer); a failed write leaves `a` as it was. */
export function putNext(configDir: string, agentId: string, a: Answer): void {
  a.rev += 1;
  try {
    put(configDir, agentId, a);
  } catch (e) {
    a.rev -= 1;
    throw e;
  }
}

/** Keep the new answer `a` unless one is kept for its message already; whether it was kept. */
export const create = (configDir: string, agentId: string, a: Answer) =>
  locked(configDir, agentId, () => {
    if (get(configDir, agentId, a.id) !== undefined) return false;
    a.rev = 0;
    a.born = 1 + Math.floor(Math.random() * (Number.MAX_SAFE_INTEGER - 1));
    put(configDir, agentId, a);
    return true;
  });

/** Forget the record `a` was read from; one made since for the same message stays. */
export const forget = (configDir: string, agentId: string, a: Answer) =>
  locked(configDir, agentId, () => {
    const c = get(configDir, agentId, a.id);
    if (c !== undefined && c.born === a.born) remove(configDir, agentId, a.id);
  });

/** The record's file name; an id that is not a plain id names no file. */
function file(id: string): string {
  if (id !== "" && id.length <= 64 && /^[A-Za-z0-9]+$/.test(id)) return `${id}.json`;
  throw new Error(`${JSON.stringify(id)} is not a message id`);
}

/** A directory's entries on disk too: a renamed file survives a power cut only then. */
function sync(d: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(d, "r");
    fsyncSync(fd);
  } catch (e) {
    throw new Error(`cannot sync ${d}: ${(e as Error).message}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Keep `a` (on disk, its directory entries too, before this returns). */
export function put(configDir: string, agentId: string, a: Answer): void {
  const d = dir(configDir, agentId);
  files.save(d, file(a.id), JSON.stringify(a));
  for (let p = d; p !== configDir && p !== dirname(p); p = dirname(p)) sync(p);
  sync(configDir);
}

/** Forget the answer to `id`. */
export function remove(configDir: string, agentId: string, id: string): void {
  const d = dir(configDir, agentId);
  files.remove(d, file(id));
  sync(d);
}

/** Whether `a`'s reply has its attachment. */
export const attached = (a: Answer) =>
  Array.isArray(a.request.attachments) && a.request.attachments.length > 0;

/** Why record `a` read from file `name` cannot be trusted, if it cannot. */
function damage(name: string, a: Answer): string | undefined {
  if (`${a.id}.json` !== name) return "it is the record of another message";
  if (a.request.reply_to !== a.id) return "its reply answers another message";
  if (a.full !== null && a.sent !== null)
    return "its reply is confirmed with its full answer still to store";
  if (a.tried && a.full !== null && !attached(a))
    return "its reply was sent with its full answer not stored";
  return undefined;
}

function load(d: string, name: string): Answer | undefined {
  const closed = (e: string) =>
    new Error(`${e}; no hosted runs until it is fixed or removed (its message may be answered)`);
  let raw: unknown;
  try {
    raw = files.loadJson(d, name);
  } catch (e) {
    throw closed((e as Error).message);
  }
  if (raw === undefined) return undefined;
  const parsed = Answer.safeParse(raw);
  if (!parsed.success)
    throw closed(`${join(d, name)} is damaged: ${parsed.error.issues[0]?.message}`);
  const why = damage(name, parsed.data);
  if (why !== undefined) throw closed(`${d}: ${name} is damaged: ${why}`);
  return parsed.data;
}

/** The answer kept for message `id`, as it is on disk now. */
export const get = (configDir: string, agentId: string, id: string) =>
  load(dir(configDir, agentId), file(id));

/** Every answer not settled yet, oldest message first; a damaged record is an error. */
export const all = (configDir: string, agentId: string) => allAt(dir(configDir, agentId));

/** The records in `d`, without creating it. */
export function allAt(d: string): Answer[] {
  let names: string[];
  try {
    names = readdirSync(d);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`cannot read ${d}: ${(e as Error).message}`);
  }
  // A save in flight is a dot file; only whole records count.
  const out: Answer[] = [];
  for (const n of names.filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort()) {
    const a = load(d, n);
    if (a !== undefined) out.push(a);
  }
  return out;
}
