/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reading and ending connection checks (hitmeup-store
// server/agent_check_end.rs): closing one with its result, expiring the ones
// nobody took or answered, and keeping only the last ended check of each
// agent (and, before one that expired, the last result).

import type { Database } from "bun:sqlite";
import { type CheckResult, CheckResultShape } from "@hitmeup/proto";
import { StoreError } from "../error.ts";

/** Where a check is: asked for, taken by the machine, ended, or expired. */
export type CheckState = "pending" | "taken" | "done" | "expired";

/** One connection check of an agent of a machine. */
export interface AgentCheck {
  id: string;
  worker_id: string;
  /** The agent's name. */
  agent: string;
  /** The digest of the command it was asked for. */
  digest: string;
  state: CheckState;
  /** Unix ms. */
  created_at: number;
  taken_at: number | null;
  finished_at: number | null;
  /** What the machine found (or the server, for a command not approved). */
  result: CheckResult | null;
  /** The server's reason for a check that expired. */
  reason: string | null;
}

/** A check no machine took expires after this long, ms. */
export const UNTAKEN_TTL_MS = 2 * 60_000;
/** A check the machine took and never answered expires after this long, ms. */
export const SILENT_TTL_MS = 5 * 60_000;
/** Why a check nobody took expired. */
export const UNTAKEN_REASON =
  "No machine took this check within 2 minutes. Check that the machine is on and its worker is running, then try again.";
/** Why a check the machine took expired. */
export const SILENT_REASON =
  "The machine took this check but sent no result within 5 minutes. Try again.";
/** Why a check ended without running: the command changed after it was asked for. */
export const CHANGED_REASON =
  "The agent's command changed after this check was asked for. Check again.";

export const COLS = "id,worker_id,agent,digest,state,created_at,taken_at,finished_at,result,reason";

/** Pending or taken. */
export const isOpen = (k: AgentCheck) => k.state === "pending" || k.state === "taken";

/** A result as the Rust server writes it: empty fields left out. */
export function checkResultToWire(r: CheckResult): Record<string, unknown> {
  return {
    answered: r.answered,
    ...(r.version === undefined ? {} : { version: r.version }),
    ...(r.models.length === 0
      ? {}
      : {
          models: r.models.map((m) => ({
            id: m.id,
            ...(m.name === "" ? {} : { name: m.name }),
            ...(m.full === undefined ? {} : { full: m.full }),
          })),
        }),
    ...(r.efforts.length === 0 ? {} : { efforts: r.efforts }),
    ...(r.reason === undefined ? {} : { reason: r.reason }),
  };
}

/** Whether two results say the same. */
export const sameResult = (a: CheckResult | null, b: CheckResult) =>
  a !== null && JSON.stringify(checkResultToWire(a)) === JSON.stringify(checkResultToWire(b));

type CheckRow = Omit<AgentCheck, "state" | "result"> & { state: string; result: string | null };

const STATES: readonly string[] = ["pending", "taken", "done", "expired"];

export function row(r: CheckRow): AgentCheck {
  if (!STATES.includes(r.state)) {
    throw new StoreError({ kind: "sqlite", message: "unknown check state" });
  }
  return { ...r, state: r.state as CheckState, result: r.result === null ? null : parse(r.result) };
}

/** A stored result; a bad one is a conversion error, as in Rust. */
function parse(text: string): CheckResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new StoreError({ kind: "sqlite", message: `check result: ${String(e)}` });
  }
  const parsed = CheckResultShape.safeParse(json);
  if (!parsed.success) {
    throw new StoreError({ kind: "sqlite", message: `check result: ${parsed.error.message}` });
  }
  return parsed.data;
}

export function get(c: Database, id: string): AgentCheck | null {
  const r = c
    .query<CheckRow, [string]>(`SELECT ${COLS} FROM worker_agent_checks WHERE id=?1`)
    .get(id);
  return r === null ? null : row(r);
}

/** Every check of a machine, oldest first. */
export function all(c: Database, worker: string): AgentCheck[] {
  return c
    .query<CheckRow, [string]>(
      `SELECT ${COLS} FROM worker_agent_checks WHERE worker_id=?1 ORDER BY created_at,id`,
    )
    .all(worker)
    .map(row);
}

/** One more check change of the machine, for its owner's open pages. */
export function bump(c: Database, worker: string): void {
  c.query("UPDATE worker_catalogs SET checks_rev=checks_rev+1 WHERE worker_id=?1").run(worker);
}

/**
 * End check `id` as `state`, with the machine's result or a reason of the
 * server's own. Older ended checks of its agent go: the last result is the
 * one kept with the agent. A check that expires found nothing, so the last
 * result before it stays: a program found missing is still missing.
 */
export function close(
  c: Database,
  id: string,
  state: CheckState,
  result: CheckResult | null,
  reason: string | null,
  now: number,
): AgentCheck {
  const json = result === null ? null : JSON.stringify(checkResultToWire(result));
  c.query(
    "UPDATE worker_agent_checks SET state=?2,finished_at=?3,result=?4,reason=?5 WHERE id=?1",
  ).run(id, state, now, json, reason);
  const done = get(c, id);
  if (done === null) throw new StoreError({ kind: "not_found" });
  const ended = state === "done" ? "'done','expired'" : "'expired'";
  c.query(
    `DELETE FROM worker_agent_checks WHERE worker_id=?1 AND agent=?2
            AND state IN (${ended}) AND id<>?3`,
  ).run(done.worker_id, done.agent, done.id);
  return done;
}

/**
 * Expire the checks of `worker` (every machine when null) that nobody took,
 * or that were taken and never answered. The machines whose checks changed,
 * each once.
 */
export function expire(c: Database, worker: string | null, now: number): string[] {
  const due = c
    .query<CheckRow, [number, number, string | null]>(
      `SELECT ${COLS} FROM worker_agent_checks WHERE (?3 IS NULL OR worker_id=?3)
            AND ((state='pending' AND created_at<=?1) OR (state='taken' AND taken_at<=?2))
            ORDER BY created_at,id`,
    )
    .all(now - UNTAKEN_TTL_MS, now - SILENT_TTL_MS, worker)
    .map(row);
  const workers: string[] = [];
  for (const check of due) {
    const why = check.state === "pending" ? UNTAKEN_REASON : SILENT_REASON;
    close(c, check.id, "expired", null, why, now);
    if (!workers.includes(check.worker_id)) {
      bump(c, check.worker_id);
      workers.push(check.worker_id);
    }
  }
  return workers;
}
