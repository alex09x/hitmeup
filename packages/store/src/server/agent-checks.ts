/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Connection checks of the catalog's agents (hitmeup-store
// server/agent_checks.rs): the owner asks for one, the machine takes it once
// and posts what it found, and one that nobody takes or answers expires. A
// check is tied to the digest of the command it was asked for: a result
// counts only while the agent still has that command.

import { type Agent, CheckRequest, type CheckResult, checkResultError, ulid } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { transaction } from "../tx.ts";
import { agentOf, approved, digestOf, liveWorker, load } from "./agent-catalog.ts";
import {
  type AgentCheck,
  all,
  bump,
  CHANGED_REASON,
  COLS,
  close,
  expire,
  get,
  isOpen,
  row,
  sameResult,
} from "./agent-check-end.ts";
import type { ServerDb } from "./index.ts";

/**
 * The last check of agent `name`'s command with `digest` that ended with a
 * result, among `checks` (oldest first). A later one that expired found
 * nothing and does not hide it.
 */
export function lastResult(
  checks: readonly AgentCheck[],
  name: string,
  digest: string,
): AgentCheck | undefined {
  return checks.findLast((k) => k.agent === name && k.digest === digest && k.state === "done");
}

/** What asking for a check did. */
export type CheckCreate =
  /** A new check waits for the machine. */
  | { created: AgentCheck }
  /** The agent has a check open for this command already: that one. */
  | { open: AgentCheck }
  /** The agent's command waits for approval on the machine: nothing runs. */
  | { awaiting_approval: true };

/** What the machine got when it asked for work. */
export interface Taken {
  /** The check to run now and its agent as the catalog has it. */
  next: { check: AgentCheck; agent: Agent } | null;
  /** Whether any check of the machine changed (taken, ended or expired). */
  changed: boolean;
}

/** What posting a result did. */
export type Finish =
  /** The result is stored as the agent's last. */
  | { finished: AgentCheck }
  /** The very same result was posted before: nothing changed. */
  | { again: AgentCheck }
  /** No such check of this machine. */
  | { missing: true }
  /** Not running on the machine now: never taken, expired, or ended otherwise. */
  | { not_open: AgentCheck }
  /** The agent's command changed while it ran: the result is dropped. */
  | { changed: AgentCheck };

/** A check request or result that breaks a rule, refused with its words. */
function valid(error: string | undefined): void {
  if (error !== undefined) throw new StoreError({ kind: "invalid", message: error });
}

/**
 * Ask for a check of an agent of the account's live machine, on the command
 * digest the owner saw. `forbidden`: not the account's live machine;
 * `not_found`: no such agent; `stale`: the command changed since. Open
 * checks of an older command of the agent end.
 */
export function createAgentCheck(
  db: ServerDb,
  account: string,
  worker: string,
  req: CheckRequest,
  now: number,
): CheckCreate {
  const request = CheckRequest.safeParse(req);
  valid(request.success ? undefined : (request.error.issues[0]?.message ?? "invalid check"));
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx): CheckCreate => {
      if (!liveWorker(tx, worker, account)) throw new StoreError({ kind: "forbidden" });
      const s = load(tx, worker);
      const agent = agentOf(s, req.agent);
      if (agent === undefined) throw new StoreError({ kind: "not_found" });
      const digest = digestOf(agent);
      if (digest !== req.digest) throw new StoreError({ kind: "stale", rev: s.rev });
      if (!approved(s, agent)) return { awaiting_approval: true };
      let changed = expire(tx, worker, now).length > 0;
      let same: AgentCheck | undefined;
      for (const k of all(tx, worker).filter((k) => k.agent === req.agent && isOpen(k))) {
        if (k.digest === digest) {
          same = k;
        } else {
          close(tx, k.id, "expired", null, CHANGED_REASON, now);
          changed = true;
        }
      }
      let out: CheckCreate;
      if (same !== undefined) {
        out = { open: same };
      } else {
        const id = ulid();
        tx.query(
          `INSERT INTO worker_agent_checks(id,worker_id,agent,digest,state,created_at)
                        VALUES(?1,?2,?3,?4,'pending',?5)`,
        ).run(id, worker, req.agent, digest, now);
        changed = true;
        const made = get(tx, id);
        if (made === null) throw new StoreError({ kind: "not_found" });
        out = { created: made };
      }
      if (changed) bump(tx, worker);
      return out;
    }),
  );
}

/** Every check the machine keeps: the open ones and the last ended one of each agent. */
export function agentChecks(db: ServerDb, worker: string): AgentCheck[] {
  return read(db, (c) => all(c, worker));
}

/** One check of a machine. */
export function agentCheck(db: ServerDb, worker: string, id: string): AgentCheck | null {
  return read(db, (c) => {
    const k = get(c, id);
    return k !== null && k.worker_id === worker ? k : null;
  });
}

/** Expire the overdue checks of one machine, or of all when null; the machines whose checks changed. */
export function expireAgentChecks(db: ServerDb, worker: string | null, now: number): string[] {
  return write(db, (c) => transaction(c, "DEFERRED", (tx) => expire(tx, worker, now)));
}

const NOT_APPROVED: CheckResult = {
  answered: false,
  models: [],
  efforts: [],
  reason: "not_approved",
};

/**
 * The live machine takes its oldest waiting check, once: no other call gets
 * it. A check whose command changed, or is no longer approved, ends at once
 * instead of running.
 */
export function takeAgentCheck(db: ServerDb, worker: string, now: number): Taken {
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      if (!liveWorker(tx, worker, null)) throw new StoreError({ kind: "forbidden" });
      const out: Taken = { changed: expire(tx, worker, now).length > 0, next: null };
      const s = load(tx, worker);
      const oldest = tx.query<Parameters<typeof row>[0], [string]>(
        `SELECT ${COLS} FROM worker_agent_checks WHERE worker_id=?1
                        AND state='pending' ORDER BY created_at,id LIMIT 1`,
      );
      for (let r = oldest.get(worker); r !== null; r = oldest.get(worker)) {
        const k = row(r);
        out.changed = true;
        const agent = agentOf(s, k.agent);
        if (agent === undefined || digestOf(agent) !== k.digest) {
          close(tx, k.id, "expired", null, CHANGED_REASON, now);
          continue;
        }
        if (!approved(s, agent)) {
          close(tx, k.id, "done", NOT_APPROVED, null, now);
          continue;
        }
        tx.query("UPDATE worker_agent_checks SET state='taken',taken_at=?2 WHERE id=?1").run(
          k.id,
          now,
        );
        const taken = get(tx, k.id);
        if (taken === null) throw new StoreError({ kind: "not_found" });
        out.next = { check: taken, agent };
        break;
      }
      if (out.changed) bump(tx, worker);
      return out;
    }),
  );
}

/** The machine posts what it found for the check it took; it becomes the agent's last one. */
export function finishAgentCheck(
  db: ServerDb,
  worker: string,
  id: string,
  result: CheckResult,
  now: number,
): Finish {
  valid(checkResultError(result));
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx): Finish => {
      if (!liveWorker(tx, worker, null)) throw new StoreError({ kind: "forbidden" });
      const k = get(tx, id);
      if (k === null || k.worker_id !== worker) return { missing: true };
      if (k.state !== "taken") {
        return k.state === "done" && sameResult(k.result, result) ? { again: k } : { not_open: k };
      }
      const agent = agentOf(load(tx, worker), k.agent);
      const same = agent !== undefined && digestOf(agent) === k.digest;
      const out: Finish = same
        ? { finished: close(tx, id, "done", result, null, now) }
        : { changed: close(tx, id, "expired", null, CHANGED_REASON, now) };
      bump(tx, worker);
      return out;
    }),
  );
}
