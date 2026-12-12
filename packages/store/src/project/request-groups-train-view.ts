/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A release train as it is stored and as it is shown (no Rust counterpart):
// the row of `release_trains`, its lookup by code (`t3`) or id, and its member
// groups with their Requests.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";
import { trainCode } from "./request-groups-train-block.ts";

/** One row of `release_trains`. */
export interface TrainRow {
  id: string;
  seq: number;
  state: groups.TrainState;
  reason: groups.DueReason;
  due_at: number;
  rev: number;
  version: string | null;
  tag: string | null;
  release_repo: string | null;
  changelog: string | null;
  release_url: string | null;
  published_at: number | null;
  run_url: string | null;
  workflow_why: string | null;
  steps: string;
  attempts: number;
  started_at: number | null;
  released_at: number | null;
  failed_at: number | null;
  end_note: string | null;
  created_at: number;
  updated_at: number;
}

/** The train of `key`: its code (`t3`, any case) or its id; null when there is none. */
export function trainRowTx(c: Database, key: string): TrainRow | null {
  const m = /^t(\d+)$/i.exec(key.trim());
  if (m !== null)
    return c
      .query<TrainRow, [number]>("SELECT * FROM release_trains WHERE seq=?1")
      .get(Number(m[1]));
  return c.query<TrainRow, [string]>("SELECT * FROM release_trains WHERE id=?1").get(key);
}

/** A member group of a train, with what its release needs. */
export interface MemberGroup {
  id: string;
  code: string;
  branch: string;
  merge_sha: string | null;
  pr_url: string | null;
  requests: { code: string; title: string; issue_number: number | null }[];
}

/** The member groups of train `id`, oldest first. */
export function membersTx(c: Database, id: string): MemberGroup[] {
  return c
    .query<Omit<MemberGroup, "requests"> & { branch: string | null }, [string]>(
      `SELECT id, code, branch, merge_sha, pr_url FROM request_groups
        WHERE train_id=?1 ORDER BY seq`,
    )
    .all(id)
    .map((g) => ({
      ...g,
      branch: g.branch ?? "",
      requests: c
        .query<MemberGroup["requests"][number], [string]>(
          `SELECT r.code AS code, r.title AS title, r.issue_number AS issue_number
             FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
            WHERE i.group_id=?1 ORDER BY i.position`,
        )
        .all(g.id),
    }));
}

/** A train as it is shown, with its code. */
export type TrainView = groups.Train & { code: string };

/** The view of a train row. */
export function viewTx(c: Database, t: TrainRow): TrainView {
  return {
    id: t.id,
    code: trainCode(t.seq),
    state: t.state,
    groups: membersTx(c, t.id).map((g) => ({
      code: g.code,
      requests: g.requests.map((r) => r.code),
    })),
    rev: t.rev,
    version: t.version,
    tag: t.tag,
    repo: t.release_repo,
    changelog: t.changelog,
    release_url: t.release_url,
    steps: JSON.parse(t.steps) as groups.ReleaseStep[],
    attempt: t.attempts,
    reason: t.reason,
    due_at: t.due_at,
    created_at: t.created_at,
    updated_at: t.updated_at,
    started_at: t.started_at,
    released_at: t.released_at,
    published_at: t.published_at,
    failed_at: t.failed_at,
    end_note: t.end_note,
  };
}

/** Train `key` (code or id), or null when there is none. */
export function releaseTrain(db: ProjectDb, key: string): TrainView | null {
  return read(db, (c) => {
    const t = trainRowTx(c, key);
    return t === null ? null : viewTx(c, t);
  });
}

/** Every train, oldest first. */
export function releaseTrains(db: ProjectDb): TrainView[] {
  return read(db, (c) =>
    c
      .query<TrainRow, []>("SELECT * FROM release_trains ORDER BY seq")
      .all()
      .map((t) => viewTx(c, t)),
  );
}
