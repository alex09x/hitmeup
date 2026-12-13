/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an end of a Run carries, and what it keeps beside it
// (hitmeup-store project/work_run_end/input.rs, replay.rs and route.rs):
// how it ended, the keyed end a repeat answers with, and the route the
// machine says it chose the model by.

import type { Database } from "bun:sqlite";
import type { Answer, GitAuthor } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import type { ProjectDb } from "./index.ts";
import type { By, Post } from "./work.ts";
import type { RunAskEnd } from "./work-run-ask.ts";
import { deviceTx, type Run } from "./work-runs.ts";

/** A review's verdict, as an outcome. */
export type VerdictOutcome = "met" | "not_met" | "cannot_check";

/** How a Run ended, as its Runner says. */
export type End =
  /** It has a result: every check of the profile passed on `head_sha` when `green`; `facts`: what was measured (JSON). */
  | {
      kind: "result";
      base_sha: string;
      head_sha: string;
      ref_name: string;
      facts: string;
      green: boolean;
      /** The identity the build committed with, when the claim pinned none (the machine's git config). */
      author?: GitAuthor;
    }
  /** It has none. */
  | { kind: "failed"; why: string }
  | { kind: "infrastructure"; why: string }
  /** It asks a linked project instead of changing anything (work-run-ask.ts). */
  | RunAskEnd
  /** A fix round that changed no code: it names the head of the candidate to submit again (work-resubmit.ts). */
  | { kind: "unchanged"; head_sha: string }
  /**
   * A build that changed nothing because what the Ticket asks is already on main
   * at `head_sha` (work-already-done.ts): `evidence` says where, and is kept.
   */
  | { kind: "already_done"; head_sha: string; evidence: string }
  | {
      kind: "review";
      candidate: string;
      base_sha: string;
      head_sha: string;
      verdict: string;
      outcome: VerdictOutcome;
      /** The external review record (JSON), when the Runner ran one. */
      ocr?: string;
    };

/** What an end comes with. */
export interface Said {
  answers: readonly Answer[];
  /** The Runner's key for this end. */
  key: string;
  /** The original end inputs, as a canonical SHA-256 digest. */
  digest: Uint8Array;
  /** The session that sends it. */
  session_id: string;
  /** The agent's own words about the Run. Never proof of anything. */
  report: string | null;
  /** How the machine chose the model of this Run (validated JSON), when it says. Never proof. */
  route: string | null;
}

/** The lines an end (or the server, taking a Run away) writes in the Ticket's thread. */
export interface EndLines {
  /** The line for the outcome as the caller knows it. */
  post: Post | null;
  /** What it says instead when this failure makes the Ticket wait for a person. */
  stuck_body: string;
  body_chars: number;
}

/**
 * Whether `said` repeats Run `run`'s end: its key, by the device that ended
 * it, with the same inputs. Another device or fence is `run_gone`, another
 * input under the key `idempotency_key_reused`.
 */
export function endAgain(c: Database, run: Run, fence: number, said: Said, by: By): boolean {
  if (run.end_key !== said.key) return false;
  const device = deviceTx(c, by.actor, said.session_id, by.now);
  if (run.agent_id !== by.actor || run.fence !== fence || device !== run.device_id) {
    throw new StoreError({ kind: "run_gone" });
  }
  // An older server did not bind the input or keep the outcome.
  if (run.end_digest === null || run.outcome === null) throw new StoreError({ kind: "run_gone" });
  if (sameBytes(run.end_digest, said.digest)) return true;
  throw new StoreError({ kind: "idempotency_key_reused" });
}

/** Return a committed end to its device, without requiring a live Run. */
export function workEndAgain(db: ProjectDb, run: Run, fence: number, said: Said, by: By): boolean {
  return read(db, (c) => endAgain(c, run, fence, said, by));
}

/** Keep the first route a Run's device sent; a repeat changes nothing. */
export function routeTx(c: Database, id: string, route: string | null): void {
  if (route !== null)
    c.query("INSERT OR IGNORE INTO work_run_routes(run_id,route) VALUES (?1,?2)").run(id, route);
}

const one = (db: ProjectDb, sql: string, key: string) =>
  read(db, (c) => c.query<{ route: string }, [string]>(sql).get(key)?.route ?? null);

/** The route of Run `id`, as its device sent it. */
export const workRunRoute = (db: ProjectDb, id: string) =>
  one(db, "SELECT route FROM work_run_routes WHERE run_id=?1", id);

/** Keep the route of a planning Run that its device ended. */
export function workKeepRoute(db: ProjectDb, id: string, route: string): void {
  write(db, (c) => routeTx(c, id, route));
}

/** The route of the newest Run of Ticket `ticket` that has one. */
export const workTicketRoute = (db: ProjectDb, ticket: string) =>
  one(
    db,
    `SELECT r.route AS route FROM work_run_routes r JOIN work_runs w ON w.id=r.run_id
                 WHERE w.ticket_id=?1 ORDER BY w.fence DESC LIMIT 1`,
    ticket,
  );

/** The route of the newest build or fix Run of Ticket `ticket` that has one (never a review's). */
export const workTicketBuildRoute = (db: ProjectDb, ticket: string) =>
  one(
    db,
    `SELECT r.route AS route FROM work_run_routes r JOIN work_runs w ON w.id=r.run_id
                 WHERE w.ticket_id=?1 AND w.purpose IN ('build','fix') ORDER BY w.fence DESC LIMIT 1`,
    ticket,
  );

/** The route of the latest plan review that reported one. */
export const workPlanReviewRoute = (db: ProjectDb, request: string) =>
  one(
    db,
    `SELECT r.route AS route FROM work_run_routes r JOIN work_plan_reviews p ON p.id=r.run_id
           WHERE p.request_id=?1 AND p.input='plan' ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1`,
    request,
  );

/** The route of the newest planning Run of Request `request` that has one. */
export const workRequestRoute = (db: ProjectDb, request: string) =>
  one(
    db,
    `SELECT r.route AS route FROM work_run_routes r JOIN work_shape_runs s ON s.id=r.run_id
                 WHERE s.request_id=?1 ORDER BY s.request_rev DESC LIMIT 1`,
    request,
  );
