/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The status of the release train as the board shows it (no Rust counterpart):
// the merged groups that wait, when the next train is due and why (a label:
// `in 3h`, `at 4 groups`, `urgent`, `requested`), the open train with its
// steps, and any old per-group release still open (it holds back a train of
// its repository).

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read } from "../conn.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupTx } from "./request-groups.ts";
import { releaseOnTx } from "./request-groups-release.ts";
import { lastReleaseAtTx, trainDueTx, waitingGroupsTx } from "./request-groups-train.ts";
import { openLegacyIdsTx } from "./request-groups-train-block.ts";
import { openTrainTx } from "./request-groups-train-start.ts";
import { type TrainView, trainRowTx, viewTx } from "./request-groups-train-view.ts";
import { effectiveTx } from "./settings.ts";

const HOUR_MS = 3_600_000;

/** The label of a due reason: `in 3h`, `at 4 groups`, `urgent`, `requested`. */
export function dueLabel(
  reason: groups.DueReason,
  at: number,
  nowMs: number,
  groupCount: number,
): string {
  if (reason === "urgent") return "urgent";
  if (reason === "asked") return "requested";
  if (reason === "groups") return `at ${groupCount} groups`;
  return `in ${Math.max(0, Math.ceil((at - nowMs) / HOUR_MS))}h`;
}

/** A merged group that waits for the next train. */
export interface WaitingGroup {
  code: string;
  requests: string[];
  merged_at: number | null;
  urgent: boolean;
}

/** An old per-group release that is still open. */
export interface LegacyRelease {
  code: string;
  state: string;
}

/** The status of the release train. */
export interface TrainStatus {
  /** `release_after_group_merge`: when off, no train starts. */
  enabled: boolean;
  /** The merged groups that wait, oldest first. */
  waiting: WaitingGroup[];
  /** When the next train is due and why; null when no group waits. */
  due: (groups.TrainDue & { label: string; now: boolean }) | null;
  /** The settings that make a train due. */
  rules: { hours: number; groups: number };
  /** When the newest release finished (unix ms), or null. */
  last_release_at: number | null;
  /** The open train (`releasing` or `waiting_for_person`), with its steps; null when none. */
  train: (TrainView & { label: string }) | null;
  /** The old per-group releases still open. */
  legacy: LegacyRelease[];
}

/** The status of the release train at `at`. */
export function trainStatusTx(c: Database, at: number): TrainStatus {
  const count = effectiveTx(c, "release_train_groups");
  const due = trainDueTx(c, at);
  const open = openTrainTx(c);
  const row = open === null ? null : trainRowTx(c, open.id);
  const train = row === null ? null : viewTx(c, row);
  return {
    enabled: releaseOnTx(c),
    waiting: waitingGroupsTx(c).map((g) => ({
      code: g.code,
      requests: g.requests.map((r) => r.code),
      merged_at: g.merged_at,
      urgent: g.urgent,
    })),
    due:
      due === null
        ? null
        : { ...due, label: dueLabel(due.reason, due.at, at, count), now: due.at <= at },
    rules: { hours: effectiveTx(c, "release_train_hours"), groups: count },
    last_release_at: lastReleaseAtTx(c),
    train:
      train === null
        ? null
        : { ...train, label: dueLabel(train.reason, train.due_at, train.created_at, count) },
    legacy: openLegacyIdsTx(c).flatMap((id) => {
      const g = groupTx(c, id);
      return g === null ? [] : [{ code: g.code, state: g.state }];
    }),
  };
}

/** The status of the release train now. */
export const trainStatus = (db: ProjectDb): TrainStatus =>
  read(db, (c) => trainStatusTx(c, now(db)));
