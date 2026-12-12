/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release workflow on a tag (no Rust counterpart). The release Run reports
// the tag it made (`release_tag`); the CI watcher reads the workflow runs of
// that tag and reports the verdict:
//   success: the release is published (`release_published_at`, `release_url`),
//     the group is `done`; a group that waited for a failed workflow is done
//     again;
//   failure: the group waits for a person (`waiting_for_person`, as for a
//     failed release) with the reason and the run link; a person retries it as
//     any failed release.
// A tag no group has is ignored; a published release is never changed again;
// the same failed run reported again changes nothing. A release train's tag is
// looked up first (request-groups-train-tag.ts); the groups of a train are not
// looked up one by one.

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { awaitedTrainTagsTx, trainTagReportTx } from "./request-groups-train-tag.ts";
import { chainReleasePublishedTx } from "./work-chain-trigger.ts";

/** The states in which a release waits for the verdict of its tag's workflow. */
const AWAITING =
  "(state='done' OR (state='waiting_for_person' AND release_workflow_why IS NOT NULL))";

/**
 * The repository of a group's release: where its Tickets landed (the Queue's
 * entries on the group's branch), else the project's only repository; null when
 * neither says.
 */
export function releaseRepoTx(c: Database, branch: string | null): string | null {
  if (branch !== null && branch !== "") {
    const q = c
      .query<{ repo: string }, [string]>(
        "SELECT repo FROM work_queue WHERE group_branch=?1 ORDER BY id LIMIT 1",
      )
      .get(branch);
    if (q !== null) return q.repo;
  }
  const all = c.query<{ name: string }, []>("SELECT name FROM work_repos LIMIT 2").all();
  return all.length === 1 ? (all[0]?.name ?? null) : null;
}

/** A release whose workflow verdict is awaited: the repository and the tag it made. */
export interface AwaitedTag {
  repo: string;
  tag: string;
}

/**
 * The (repository, tag) pairs whose release workflow verdict is awaited, each
 * once: the groups' own releases and the trains (a train with no repository
 * is not listed); published releases are not listed.
 */
export function awaitedReleaseTags(db: ProjectDb): AwaitedTag[] {
  return read(db, (c) => {
    const groups = c
      .query<AwaitedTag, []>(
        `SELECT DISTINCT release_repo AS repo, release_tag AS tag FROM request_groups
          WHERE release_tag IS NOT NULL AND release_repo IS NOT NULL AND train_id IS NULL
            AND release_published_at IS NULL AND ${AWAITING}`,
      )
      .all();
    const seen = new Set<string>();
    return [...groups, ...awaitedTrainTagsTx(c)]
      .filter((a) => {
        const key = `${a.repo.toLowerCase()}\0${a.tag}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => (a.repo === b.repo ? cmp(a.tag, b.tag) : cmp(a.repo, b.repo)));
  });
}

/** The order of two names, as SQLite's ORDER BY gives it (binary). */
function cmp(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** What a tag report did. */
export interface ReleaseTagApplied {
  /** False when no group awaits the tag, or the report repeats what is recorded. */
  applied: boolean;
  /** The group of the tag, when there is one. */
  code: string | null;
  state: string | null;
}

interface Row {
  id: string;
  code: string;
  state: string;
  release_published_at: number | null;
  release_run_url: string | null;
  release_workflow_why: string | null;
}

/** The workflow run on a tag reported: see the file's comment. */
export function releaseTagReport(
  db: ProjectDb,
  repo: string,
  report: Omit<groups.ReleaseTagReport, "repo">,
): ReleaseTagApplied {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const at = now(db);
      // A train with the tag first: its members are not looked at one by one.
      const train = trainTagReportTx(tx, repo, report, at);
      if (train !== null) return train;
      // The newest group of the tag in this repository: the same tag of another repository is not its.
      const g = tx
        .query<Row, [string, string]>(
          `SELECT id, code, state, release_published_at, release_run_url, release_workflow_why
             FROM request_groups WHERE release_tag=?1 AND release_repo=?2 COLLATE NOCASE
              AND train_id IS NULL
            ORDER BY seq DESC LIMIT 1`,
        )
        .get(report.tag, repo);
      if (g === null) return { applied: false, code: null, state: null };
      const none = { applied: false, code: g.code, state: g.state };
      if (g.release_published_at !== null) return none;
      const waitingOnWorkflow = g.state === "waiting_for_person" && g.release_workflow_why !== null;
      if (g.state !== "done" && !waitingOnWorkflow) return none;
      if (report.ok) {
        // The release note is what the release Run left on the group, before the published line replaces it.
        const changelog =
          tx
            .query<{ end_note: string | null }, [string]>(
              "SELECT end_note FROM request_groups WHERE id=?1",
            )
            .get(g.id)?.end_note ?? "";
        tx.query(
          `UPDATE request_groups SET state='done', release_url=?2, release_published_at=?3,
                  released_at=COALESCE(released_at, ?3), release_failed_at=NULL,
                  release_run_url=?4, release_workflow_why=NULL,
                  end_note=?5, rev=rev+1, updated_at=?3 WHERE id=?1`,
        ).run(
          g.id,
          report.release_url ?? null,
          at,
          report.run_url,
          `Released: published ${report.release_url}.`.slice(0, 4_000),
        );
        chainReleasePublishedTx(tx, g.id, changelog, at);
        return { applied: true, code: g.code, state: "done" };
      }
      // The same failed run again: nothing changes.
      if (waitingOnWorkflow && g.release_run_url === report.run_url) return none;
      const note = `The release workflow on tag ${report.tag} failed: ${report.why} Run: ${report.run_url}. A person retries it.`;
      tx.query(
        `UPDATE request_groups SET state='waiting_for_person', released_at=NULL,
                release_failed_at=?2, release_started_at=NULL, release_run_url=?3,
                release_workflow_why=?4, end_note=?5, rev=rev+1, updated_at=?2 WHERE id=?1`,
      ).run(g.id, at, report.run_url, report.why ?? null, note.slice(0, 4_000));
      return { applied: true, code: g.code, state: "waiting_for_person" };
    }),
  );
}
