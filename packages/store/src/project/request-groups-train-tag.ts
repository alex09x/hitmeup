/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release workflow on a train's tag (no Rust counterpart). The train is
// already `done` at its Run's success; the tag's CI only publishes:
//   success, on a train that is `done` and not published or that waits after
//     a workflow failure: the train is `done` with `release_url`,
//     `published_at` and the run link, once, on the train and its member
//     groups (`released_at` restored if a failure cleared it), and the chain
//     event `group_release_published` fires once with the train's changelog;
//   failure, on a `done` train that is not published: it waits for a person
//     with the run link and the reason, and `released_at` is cleared on the
//     train and its members; the same failed run again changes nothing, also
//     after a person's retry sent it `releasing` with its steps and the next
//     Run released it again (the train keeps that run's link in `run_url`).
// A published train never changes again.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { trainCode } from "./request-groups-train-block.ts";
import type { TrainRow } from "./request-groups-train-view.ts";
import { chainTrainPublishedTx } from "./work-chain-trigger.ts";

/** The trains whose release workflow verdict is awaited. */
const AWAITING = `published_at IS NULL AND tag IS NOT NULL AND release_repo IS NOT NULL
  AND (state='done' OR (state='waiting_for_person' AND workflow_why IS NOT NULL))`;

/** The (repository, tag) pairs of the trains whose workflow verdict is awaited. */
export function awaitedTrainTagsTx(c: Database): { repo: string; tag: string }[] {
  return c
    .query<{ repo: string; tag: string }, []>(
      `SELECT DISTINCT release_repo AS repo, tag FROM release_trains WHERE ${AWAITING}`,
    )
    .all();
}

/** What a tag report did (the train's code as `code`). */
export interface TrainTagApplied {
  applied: boolean;
  code: string;
  state: string;
}

/**
 * The workflow run on tag `report.tag` of repository `repo` reported: null
 * when no train has that tag there (the groups are looked at then).
 */
export function trainTagReportTx(
  tx: Database,
  repo: string,
  report: Omit<groups.ReleaseTagReport, "repo">,
  at: number,
): TrainTagApplied | null {
  const t = tx
    .query<TrainRow, [string, string]>(
      `SELECT * FROM release_trains WHERE tag=?1 AND release_repo=?2 COLLATE NOCASE
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(report.tag, repo);
  if (t === null) return null;
  const code = trainCode(t.seq);
  const none = { applied: false, code, state: t.state };
  if (t.published_at !== null) return none;
  const waitingOnWorkflow = t.state === "waiting_for_person" && t.workflow_why !== null;
  if (t.state !== "done" && !waitingOnWorkflow) return none;
  if (report.ok) {
    const url = report.release_url ?? null;
    tx.query(
      `UPDATE release_trains SET state='done', release_url=?2, published_at=?3,
              released_at=COALESCE(released_at, ?3), failed_at=NULL, run_url=?4,
              workflow_why=NULL, end_note=?5, rev=rev+1, updated_at=?3 WHERE id=?1`,
    ).run(t.id, url, at, report.run_url, `Released: published ${url}.`.slice(0, 4_000));
    tx.query(
      `UPDATE request_groups SET release_url=?2, release_published_at=?3,
              released_at=COALESCE(released_at, ?3), release_run_url=?4,
              release_workflow_why=NULL, rev=rev+1, updated_at=?3 WHERE train_id=?1`,
    ).run(t.id, url, at, report.run_url);
    chainTrainPublishedTx(tx, t.id, t.changelog ?? "", at);
    return { applied: true, code, state: "done" };
  }
  // The same failed run again: nothing changes. `run_url` keeps the last failed
  // run through the retry and the next Run's success, so a watcher that sends
  // that run again after the retry does not reopen the train.
  if (t.run_url === report.run_url) return none;
  const note = `The release workflow on tag ${report.tag} failed: ${report.why} Run: ${report.run_url}. A person retries it.`;
  tx.query(
    `UPDATE release_trains SET state='waiting_for_person', released_at=NULL, failed_at=?2,
            started_at=NULL, run_url=?3, workflow_why=?4, end_note=?5, rev=rev+1, updated_at=?2
      WHERE id=?1`,
  ).run(t.id, at, report.run_url, report.why ?? null, note.slice(0, 4_000));
  tx.query(
    `UPDATE request_groups SET released_at=NULL, release_run_url=?2, release_workflow_why=?3,
            rev=rev+1, updated_at=?4 WHERE train_id=?1`,
  ).run(t.id, report.run_url, report.why ?? null, at);
  return { applied: true, code, state: "waiting_for_person" };
}
