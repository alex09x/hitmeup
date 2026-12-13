/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The inputs an enrolled device may take in a Run (hitmeup-store
// project/work_run_assignment.rs).

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import type { Ticket } from "./work.ts";
import type { Allowed } from "./work-claim-input.ts";
import { candidateTx, independent } from "./work-review.ts";
import { RUN, type Run } from "./work-runs.ts";
import { rule } from "./work-sender.ts";
import { type Profile, profileRevisionTx, profileTx, type Runner, repoTx } from "./work-setup.ts";

export const ROLE_BUILDER = "builder";
export const ROLE_REVIEWER = "reviewer";

/** What a Run is handed: the profile revision, the repository, and the result a review checks. */
export interface Assignment {
  profile: Profile;
  repo: string;
  url: string;
  base: string;
  candidate_id: string | null;
}

/** Only a worker role with a live grant may use dynamic catalog routing. */
export function managedReviewer(c: Database, device: string): boolean {
  return (
    c
      .query(
        "SELECT 1 FROM worker_team_grants WHERE device_id=?1 AND role='reviewer' AND retired_at IS NULL",
      )
      .get(device) !== null
  );
}

const notFound = () => new StoreError({ kind: "not_found" });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What `runner` is handed for `purpose` on `ticket`, if the machine's owner allowed it (`allowed`). */
export function assignmentTx(
  c: Database,
  ticket: Ticket,
  runner: Runner,
  purpose: string,
  allowed: readonly Allowed[],
  catalogReview = false,
): Assignment {
  let a: Assignment;
  if (purpose === "review") {
    const build = candidateTx(c, ticket);
    if (build === null) throw new StoreError({ kind: "run_gone" });
    if (
      !independent(build, runner) &&
      !(catalogReview && build.agent_id !== runner.agent_id && managedReviewer(c, runner.device_id))
    )
      throw rule("A review goes to another agent of a different model family.");
    const profile = profileRevisionTx(c, build.profile, build.profile_rev);
    if (profile === null) throw notFound();
    a = {
      profile,
      repo: build.repo,
      url: build.repo_url,
      base: build.base,
      candidate_id: build.id,
    };
  } else {
    const profile = ticket.profile === null ? null : profileTx(c, ticket.profile);
    if (profile === null)
      throw rule("This Ticket names no check profile. A Runner takes only work it can check.");
    const repo = repoTx(c, profile.repo);
    if (repo === null) throw notFound();
    a = { profile, repo: repo.name, url: repo.url, base: repo.base, candidate_id: null };
  }
  const ok = allowed.some(
    (e) =>
      same(e.profile, a.profile.name) &&
      e.rev === a.profile.rev &&
      e.sha256 === a.profile.sha256 &&
      same(e.repo, a.repo) &&
      e.url === a.url &&
      e.base === a.base,
  );
  if (!ok) {
    if (purpose === "review") throw new StoreError({ kind: "review_policy_unavailable" });
    throw rule("The machine's owner did not allow this repository and check profile.");
  }
  return a;
}

/** The Run of the same Ticket that built or fixed just before `run`; null when `run` is the first. */
export function workRunBefore(db: ProjectDb, run: Run): Run | null {
  return read(db, (c) =>
    c
      .query<Run, [string, number]>(
        `SELECT ${RUN} FROM work_runs
                     WHERE ticket_id=?1 AND fence<?2 AND purpose<>'review'
                     ORDER BY fence DESC LIMIT 1`,
      )
      .get(run.ticket_id, run.fence),
  );
}

/** A fix starts from the last result in the exact repository binding. */
export function workPreviousResult(db: ProjectDb, run: Run): Run | null {
  return read(db, (c) =>
    c
      .query<Run, [string, number, string, string, string]>(
        `SELECT ${RUN} FROM work_runs
                     WHERE ticket_id=?1 AND fence<?2 AND repo=?3 AND repo_url=?4 AND base=?5
                       AND purpose<>'review' AND state='done' AND head_sha IS NOT NULL AND ref IS NOT NULL
                     ORDER BY fence DESC LIMIT 1`,
      )
      .get(run.ticket_id, run.fence, run.repo, run.repo_url, run.base),
  );
}
