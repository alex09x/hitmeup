/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups of Requests, read side (no Rust counterpart): a group with its
// Requests in order, the reason of the decision that formed it, and the
// reason each Request is there. A Request is in at most one group (the
// primary key of `request_group_items`). The writes are in
// request-groups-write.ts and request-groups-move.ts.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";

/** One Request of a group. */
export interface GroupItem {
  request_id: string;
  /** The Request's code. */
  code: string;
  title: string;
  /** The Request's own state. */
  request_state: string;
  /** The GitHub issue number it was made from, if any. */
  issue_number: number | null;
  position: number;
  /** Why it is in this group. */
  reason: string;
}

/** A group with its Requests, in order. */
export interface RequestGroup {
  id: string;
  /** `g1`. */
  code: string;
  state: groups.GroupState;
  /** The reason of the decision that formed it. */
  reason: string;
  /** The decision that made it (one decision may make several groups). */
  decision_id: string;
  /** The poll its Requests came from, when known. */
  batch_id: string | null;
  rev: number;
  created_at: number;
  created_by: string;
  updated_at: number;
  approved_at: number | null;
  approved_by: string | null;
  /** The group's one PR, once the review passed. */
  pr_url: string | null;
  /** When the group was merged into the base. */
  merged_at: number | null;
  /** What the end of the group says now (a problem sent back, and to whom). */
  end_note: string | null;
  /** Why the group waits while a Ticket of it waits for a person (state `waiting_for_person`); null otherwise. */
  wait_reason: string | null;
  /** When the release after the merge succeeded; null for a group not released (no release rules, or not yet). */
  released_at: number | null;
  /** When the release failed and waits for a person (the reason is `end_note`); null otherwise. */
  release_failed_at: number | null;
  /** The release steps the release Runs reported as done. */
  release_steps: groups.ReleaseStep[];
  /** The tag the release made, when its Run reported one. */
  release_tag: string | null;
  /** The repository (owner/name) the release tag is in, when the Run reported one. */
  release_repo: string | null;
  /** The release link, once the release workflow on the tag succeeded. */
  release_url: string | null;
  /** When the release workflow on the tag succeeded (the release is published). */
  release_published_at: number | null;
  /** The failed release workflow run, while the group waits for a person for it. */
  release_run_url: string | null;
  /** Why the release workflow failed. */
  release_workflow_why: string | null;
  /** How many commits of the base the group branch lacks, as the Queue measured it; null: not measured. */
  behind: number | null;
  /** When the Queue reported `behind`. */
  behind_at: number | null;
  /** The base branch `behind` counts against. */
  behind_base: string | null;
  /** The group merge Run: idle, wanted, running, ready (to land) or failed (waits for the lead). */
  merge_state: "idle" | "wanted" | "running" | "ready" | "failed";
  /** Failed attempts of the merge Run since the branch was last up to date. */
  merge_attempts: number;
  /** While the merge has failed: what to do by hand (the branch, the base, the paths, the steps). */
  merge_note: string | null;
  /** When the group entered merging (unix ms); null outside merging. */
  merging_since: number | null;
  /** Every refusal of the group's merge the Queue reported. */
  refusals_total: number;
  /** The reason of the last refusal (behind, conflict, other); null: none yet. */
  refusal_reason: string | null;
  /** Marked as a hotfix: the release train is due at once and takes this group along. */
  urgent: boolean;
  requests: GroupItem[];
}

type GroupRow = Omit<RequestGroup, "requests" | "release_steps" | "urgent"> & {
  seq: number;
  release_steps: string;
  urgent: number;
};

export const GROUP_COLS = `id, seq, code, state, reason, decision_id, batch_id, rev, created_at,
  created_by, updated_at, approved_at, approved_by, pr_url, merged_at, end_note, wait_reason,
  released_at, release_failed_at, release_steps, release_tag, release_repo, release_url,
  release_published_at, release_run_url, release_workflow_why,
  behind, behind_at, behind_base, merge_state, merge_attempts, merge_note,
  merging_since, refusals_total, refusal_reason, urgent`;

const ITEM_SELECT = `SELECT i.group_id AS group_id, i.request_id AS request_id, r.code AS code,
  r.title AS title, r.state AS request_state, r.issue_number AS issue_number,
  i.position AS position, i.reason AS reason
  FROM request_group_items i JOIN work_requests r ON r.id = i.request_id`;

type ItemRow = GroupItem & { group_id: string };

const view = (g: GroupRow, items: ItemRow[]): RequestGroup => {
  const { seq: _seq, release_steps, urgent, ...rest } = g;
  return {
    ...rest,
    urgent: urgent === 1,
    release_steps: JSON.parse(release_steps) as groups.ReleaseStep[],
    requests: items.filter((i) => i.group_id === g.id).map(({ group_id: _g, ...item }) => item),
  };
};

/** The group `key` names (its id, or its code in any case), with its Requests. */
export function groupTx(c: Database, key: string): RequestGroup | null {
  const g = c
    .query<GroupRow, [string]>(`SELECT ${GROUP_COLS} FROM request_groups WHERE id=?1 OR code=?1`)
    .get(key);
  if (g === null) return null;
  const items = c
    .query<ItemRow, [string]>(`${ITEM_SELECT} WHERE i.group_id=?1 ORDER BY i.position`)
    .all(g.id);
  return view(g, items);
}

/** The id of the group Request `requestId` is in, if any. */
export function groupIdOfTx(c: Database, requestId: string): string | null {
  return (
    c
      .query<{ group_id: string }, [string]>(
        "SELECT group_id FROM request_group_items WHERE request_id=?1",
      )
      .get(requestId)?.group_id ?? null
  );
}

/** Every group of the project with its Requests, oldest first. */
export function requestGroups(db: ProjectDb): RequestGroup[] {
  return read(db, (c) => {
    const items = c.query<ItemRow, []>(`${ITEM_SELECT} ORDER BY i.group_id, i.position`).all();
    return c
      .query<GroupRow, []>(`SELECT ${GROUP_COLS} FROM request_groups ORDER BY seq`)
      .all()
      .map((g) => view(g, items));
  });
}

/** The group `key` names (id or code) with its Requests, or null. */
export const requestGroup = (db: ProjectDb, key: string): RequestGroup | null =>
  read(db, (c) => groupTx(c, key));

/** The group Request `key` (id or code) is in, or null (no group, or no such Request). */
export function groupOfRequest(db: ProjectDb, key: string): RequestGroup | null {
  return read(db, (c) => {
    const id = c
      .query<{ id: string }, [string]>("SELECT id FROM work_requests WHERE id=?1 OR code=?1")
      .get(key)?.id;
    const gid = id === undefined ? null : groupIdOfTx(c, id);
    return gid === null ? null : groupTx(c, gid);
  });
}
