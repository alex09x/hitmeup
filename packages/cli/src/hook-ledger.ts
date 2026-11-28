/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The offered-message ledger of one harness session, a binding
// (crates/hmu/src/hook_ledger.rs): which deliveries were already offered to
// the agent (as a digest or a wake), so none is offered twice; the waiter
// generation, so only the newest waiter may wake the agent; and the harness
// process that holds the binding now.
//
// An offer is an attempt: `claim` takes the ids nobody offered or claimed,
// under the lock, and returns an attempt token; `confirm` (the output reached
// the harness) or `abort` (it did not) acts on that attempt only, and does
// nothing once a fence (clear, resume, takeover) dropped it. A claim whose
// hook died lapses after INFLIGHT_MS. A Claude wake (exit 2) is never
// confirmed by the hook itself: only the agent's own read (`receipt`, from
// its MCP tools) records it, and an id woken MAX_WAKES times without one is
// left to digests. The file is shared with the Rust hmu: same names, same
// fields in the same order.

import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { lock } from "./lock.ts";

/** A safety bound on remembered offered ids (pruning keeps it far lower). */
export const KEEP = 20_000;
/** How long an unconfirmed offer holds its ids back (ms). */
export const INFLIGHT_MS = 60_000;
/** Wakes for one delivery without the agent reading it. */
export const MAX_WAKES = 2;
/** How long a bridge notice whose arrival is unknown holds its ids back (ms). */
export const NOTICE_SETTLE_MS = 35 * 60_000;

/** A bridge notice not settled yet: found in the session, or NOTICE_SETTLE_MS passed. */
export interface Notice {
  marker: string;
  ids: string[];
  at: number;
}

/** Ids being offered now, not confirmed yet. */
export interface Inflight {
  ids: string[];
  at: number;
  attempt: number;
}

/** A random odd attempt token, within the integers JSON keeps exactly. */
const token = () => Number(randomBytes(6).readUIntBE(0, 6) | 1);

export class State {
  /** Offered message ids, oldest first. */
  offered: string[] = [];
  /** The newest waiter's generation. */
  generation = 0;
  /** While a waiter is armed: when it gives up (ms). */
  armed_until: number | null = null;
  /** The last wake that reached the harness. */
  last_wake_at: number | null = null;
  /** The last wake attempted, reached or not. */
  last_attempt_at: number | null = null;
  /** The armed waiter's pid, and when it last looked: `doctor` checks both. */
  waiter_pid: number | null = null;
  looked_at: number | null = null;
  /** Offers whose output is not confirmed yet. */
  inflight: Inflight[] = [];
  /** The harness process holding this binding: `pid@birth`. */
  holder: string | null = null;
  /** Wakes sent per delivery the agent has not read yet. */
  wakes: Record<string, number> = Object.create(null);
  /** Bridge notices not settled yet. */
  notices: Notice[] = [];

  /** A state from its stored JSON; unknown or broken parts are their defaults. */
  static from(v: unknown): State {
    const s = new State();
    if (v === null || typeof v !== "object") return s;
    const o = v as Record<string, unknown>;
    const n = (x: unknown) => (typeof x === "number" ? x : null);
    if (Array.isArray(o.offered)) s.offered = o.offered.filter((x) => typeof x === "string");
    s.generation = n(o.generation) ?? 0;
    s.armed_until = n(o.armed_until);
    s.last_wake_at = n(o.last_wake_at);
    s.last_attempt_at = n(o.last_attempt_at);
    s.waiter_pid = n(o.waiter_pid);
    s.looked_at = n(o.looked_at);
    if (Array.isArray(o.inflight)) s.inflight = o.inflight as Inflight[];
    s.holder = typeof o.holder === "string" ? o.holder : null;
    if (o.wakes && typeof o.wakes === "object") {
      for (const [k, x] of Object.entries(o.wakes)) if (typeof x === "number") s.wakes[k] = x;
    }
    if (Array.isArray(o.notices)) s.notices = o.notices as Notice[];
    return s;
  }

  /** The stored JSON, fields in the Rust order, wakes by sorted id. */
  toJSON(): unknown {
    const wakes: Record<string, number> = {};
    for (const k of Object.keys(this.wakes).sort()) wakes[k] = this.wakes[k] as number;
    return {
      offered: this.offered,
      generation: this.generation,
      armed_until: this.armed_until,
      last_wake_at: this.last_wake_at,
      last_attempt_at: this.last_attempt_at,
      waiter_pid: this.waiter_pid,
      looked_at: this.looked_at,
      inflight: this.inflight,
      holder: this.holder,
      wakes,
      notices: this.notices,
    };
  }

  /** Offered, claimed by an offer that has not lapsed, or in a bridge notice not settled. */
  wasOffered(id: string, now: number): boolean {
    return (
      this.offered.includes(id) ||
      this.inflight.some((f) => now - f.at < INFLIGHT_MS && f.ids.includes(id)) ||
      this.notices.some((n) => now - n.at < NOTICE_SETTLE_MS && n.ids.includes(id))
    );
  }

  /** Claim those of `ids` nobody offered or claimed: the attempt's token and its ids (none: 0). */
  claim(ids: readonly string[], now: number): [number, string[]] {
    this.inflight = this.inflight.filter((f) => now - f.at < INFLIGHT_MS);
    const free = ids.filter((i) => !this.wasOffered(i, now));
    if (free.length === 0) return [0, free];
    const attempt = token();
    this.inflight.push({ ids: [...free], at: now, attempt });
    return [attempt, free];
  }

  /** Attempt `attempt` reached the harness: its ids are offered. Whether it was still there. */
  confirm(attempt: number): boolean {
    const i = this.inflight.findIndex((f) => f.attempt === attempt);
    if (i < 0) return false;
    const [f] = this.inflight.splice(i, 1);
    for (const id of f?.ids ?? []) this.offer(id);
    return true;
  }

  /** Attempt `attempt` did not reach the harness: its ids are free. */
  abort(attempt: number): void {
    this.inflight = this.inflight.filter((f) => f.attempt !== attempt);
  }

  /** The agent read `ids` (its tools showed them): offered, whatever claims them; no more wakes. */
  receipt(ids: readonly string[]): void {
    for (const f of this.inflight) f.ids = f.ids.filter((i) => !ids.includes(i));
    this.inflight = this.inflight.filter((f) => f.ids.length > 0);
    for (const id of ids) {
      delete this.wakes[id];
      this.offer(id);
    }
  }

  /** Whether `id` may still wake the agent (MAX_WAKES unread wakes). */
  mayWake(id: string): boolean {
    return (this.wakes[id] ?? 0) < MAX_WAKES;
  }

  /** A wake was sent for `ids`. */
  woke(ids: readonly string[]): void {
    for (const id of ids) this.wakes[id] = (this.wakes[id] ?? 0) + 1;
  }

  /** The wake for `ids` surely did not reach the harness: it does not count. */
  unwoke(ids: readonly string[]): void {
    for (const id of ids) {
      const n = this.wakes[id];
      if (n === undefined) continue;
      if (n <= 1) delete this.wakes[id];
      else this.wakes[id] = n - 1;
    }
  }

  /** Forget offers and wakes of deliveries that no longer wait (`pending` is the complete set). */
  prune(pending: ReadonlySet<string>): void {
    this.offered = this.offered.filter((o) => pending.has(o));
    for (const id of Object.keys(this.wakes)) if (!pending.has(id)) delete this.wakes[id];
  }

  /** Every waiter armed so far is stale, and no attempt begun before may record an offer. */
  fence(): void {
    this.generation += 1;
    this.inflight = [];
    this.disarm();
  }

  /** No waiter is armed any more. */
  disarm(): void {
    this.armed_until = null;
    this.waiter_pid = null;
    this.looked_at = null;
  }

  offer(id: string): void {
    if (this.offered.includes(id)) return;
    this.offered.push(id);
    if (this.offered.length > KEEP) this.offered.splice(0, this.offered.length - KEEP);
  }
}

/** A harness session id as a file name: `[A-Za-z0-9_-]`, at most 128; anything else `default`. */
export const sessionName = (id: string | undefined | null) =>
  typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : "default";

/** Where the bindings of an agent live: a directory of their own, apart from its policy. */
const bindingsDir = (configDir: string, agentId: string) =>
  join(configDir, "hooks", agentId, "bindings");

/** The ledger of `agentId` in harness session `session`. */
export class Ledger {
  private constructor(
    readonly path: string,
    private readonly lockPath: string,
  ) {}

  static open(configDir: string, agentId: string, session: string): Ledger {
    const dir = bindingsDir(configDir, agentId);
    files.createDir(dir);
    const path = join(dir, `${session}.json`);
    // A ledger from before bindings had their own directory moves in (never the policy).
    const old = join(configDir, "hooks", agentId, `${session}.json`);
    try {
      if (session !== "policy" && statSync(old).isFile() && !exists(path)) renameSync(old, path);
    } catch {
      // No old ledger.
    }
    return new Ledger(path, join(dir, `${session}.lock`));
  }

  /** Every ledger of the agent on this machine (session names). */
  static sessions(configDir: string, agentId: string): string[] {
    try {
      return readdirSync(bindingsDir(configDir, agentId))
        .filter((n) => n.endsWith(".json"))
        .map((n) => n.slice(0, -5))
        .filter((s) => sessionName(s) === s);
    } catch {
      return [];
    }
  }

  /** Run `f` on the state under the lock, and save what it leaves when it changed. */
  async update<T>(f: (s: State) => T): Promise<T> {
    using _ = await lock(this.lockPath);
    const s = this.load();
    const before = JSON.stringify(s);
    const out = f(s);
    const after = JSON.stringify(s);
    if (after === before && exists(this.path)) return out;
    const tmp = `${this.path.slice(0, -5)}.json.tmp`;
    writeFileSync(tmp, after);
    renameSync(tmp, this.path);
    return out;
  }

  /** The state now: empty when there is none or it is unreadable. */
  load(): State {
    try {
      return State.from(JSON.parse(readFileSync(this.path, "utf8")));
    } catch {
      return new State();
    }
  }
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}
