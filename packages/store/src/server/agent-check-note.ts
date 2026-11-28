/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the machine found by itself about an agent's connection, without a
// check the owner asked for (hitmeup-store server/agent_check_note.rs): its
// migration brings an agent whose ACP adapter is not installed, and says why
// it is not connected. The result becomes the agent's last check, for the
// command it has now.

import { type CheckResult, checkResultError, commandDigest, ulid } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { transaction } from "../tx.ts";
import { agentOf, liveWorker, load } from "./agent-catalog.ts";
import { type AgentCheck, all, bump, close, isOpen, sameResult } from "./agent-check-end.ts";
import type { ServerDb } from "./index.ts";

/** What noting a result did. */
export interface Noted {
  /** The agent's last check now. */
  check: AgentCheck;
  /** Whether it is new: the same last result again changes nothing. */
  changed: boolean;
}

/**
 * The live machine found `result` for agent `name` whose command has
 * `digest`. `not_found`: no such agent; `stale`: its command is another one
 * now. A check that is open for the agent stays as it is.
 */
export function noteAgentCheck(
  db: ServerDb,
  worker: string,
  name: string,
  digest: string,
  result: CheckResult,
  now: number,
): Noted {
  const error = checkResultError(result);
  if (error !== undefined) throw new StoreError({ kind: "invalid", message: error });
  return write(db, (c) =>
    transaction(c, "DEFERRED", (tx) => {
      if (!liveWorker(tx, worker, null)) throw new StoreError({ kind: "forbidden" });
      const s = load(tx, worker);
      const agent = agentOf(s, name);
      if (agent === undefined) throw new StoreError({ kind: "not_found" });
      if (commandDigest(agent.command, name) !== digest) {
        throw new StoreError({ kind: "stale", rev: s.rev });
      }
      const last = all(tx, worker).findLast((k) => k.agent === name && !isOpen(k));
      if (last !== undefined && last.digest === digest && sameResult(last.result, result)) {
        return { check: last, changed: false };
      }
      const id = ulid();
      tx.query(
        `INSERT INTO worker_agent_checks(id,worker_id,agent,digest,state,created_at,taken_at)
                VALUES(?1,?2,?3,?4,'taken',?5,?5)`,
      ).run(id, worker, name, digest, now);
      const check = close(tx, id, "done", result, null, now);
      bump(tx, worker);
      return { check, changed: true };
    }),
  );
}
