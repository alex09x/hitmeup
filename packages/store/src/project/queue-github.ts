/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the Queue reports of a landing through GitHub: a PR waits on GitHub, it
// was merged, it came back (closed without merge, a red GitHub check, a
// conflict), the commit went to the Ticket's branch only, and the working
// folder's base branch was left alone. Each report is the same on a repeat:
// after a restart the Queue sends it again under a new key, and the entry's
// own record shows it was made, so nothing is added to the journal.

import type { Database } from "bun:sqlite";
import { read } from "../conn.ts";
import { StoreError } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import { type Entry, intent } from "./queue.ts";
import { type Applied, before, finishTicket, red } from "./queue-finish.ts";
import { queueEffectiveLandingTx } from "./queue-landing.ts";
import type { Ticket } from "./work.ts";

type ReturnReason = "closed" | "checks" | "required_checks" | "conflict";

export type GithubStep =
  | {
      kind: "gh_waiting";
      branch: string;
      branch_url: string | null;
      pr_number: number;
      pr_url: string;
    }
  | { kind: "gh_merged"; base: string }
  | { kind: "gh_returned"; reason: ReturnReason; why: string }
  | { kind: "gh_branch"; branch: string; branch_url: string }
  | { kind: "folder_note"; note: string };

const KINDS = ["gh_waiting", "gh_merged", "gh_returned", "gh_branch", "folder_note"];

export const isGithub = (s: { kind: string }): s is GithubStep => KINDS.includes(s.kind);

/** What entry `id` recorded of its GitHub landing. */
interface Recorded {
  phase: string;
  gh_state: string | null;
  pr_number: number | null;
  pr_url: string | null;
  gh_branch: string | null;
  gh_branch_url: string | null;
  folder_note: string | null;
  gh_why: string | null;
  observed_sha: string | null;
}

const recorded = (c: Database, id: number): Recorded => {
  const r = c
    .query<Recorded, [number]>(
      `SELECT phase,gh_state,pr_number,pr_url,gh_branch,gh_branch_url,folder_note,gh_why,observed_sha
         FROM work_queue WHERE id=?1`,
    )
    .get(id);
  if (r === null) throw new StoreError({ kind: "not_found" });
  return r;
};

/** The state a returned PR leaves on the entry: a red GitHub check is `red`. */
const returned = (reason: ReturnReason) =>
  reason === "checks" || reason === "required_checks" ? "red" : reason;

const gone = () => new StoreError({ kind: "run_gone" });

/** Whether the entry already shows exactly this report, every field the same. */
function exact(r: Recorded, step: GithubStep): boolean {
  switch (step.kind) {
    case "folder_note":
      return r.folder_note === step.note;
    case "gh_waiting":
      return (
        r.gh_state === "waiting" &&
        r.pr_number === step.pr_number &&
        r.pr_url === step.pr_url &&
        r.gh_branch === step.branch &&
        r.gh_branch_url === step.branch_url
      );
    case "gh_merged":
      return r.gh_state === "merged" && r.observed_sha === step.base;
    case "gh_returned":
      return r.gh_state === returned(step.reason) && r.gh_why === step.why;
    case "gh_branch":
      return (
        r.gh_state === "branch" &&
        r.gh_branch === step.branch &&
        r.gh_branch_url === step.branch_url
      );
  }
}

/**
 * Whether `step` needs no lease of the Queue: the entry already shows this
 * very report (nothing to change), or it is a new note on an entry that landed,
 * from the device and fence that landed it. Any other report, including one
 * with corrected details, must hold the lease.
 */
export function githubUnheld(
  c: Database,
  q: Entry,
  step: GithubStep,
  device: string,
  fence: number,
): boolean {
  const r = recorded(c, q.id);
  if (exact(r, step)) return true;
  return (
    step.kind === "folder_note" && r.phase === "done" && q.device === device && q.fence === fence
  );
}

/** Apply a GitHub report (the entry holds the Queue's lease unless `githubUnheld`). */
export function githubApply(
  c: Database,
  project: string,
  q: Entry,
  t: Ticket,
  step: GithubStep,
  now: number,
): Applied {
  const r = recorded(c, q.id);
  if (exact(r, step)) return [t.state, q.phase, null];
  switch (step.kind) {
    case "gh_waiting": {
      if (!intent(q) || (r.gh_state !== null && r.gh_state !== "waiting")) throw gone();
      // A PR merged into another branch is not the landing: the pass then waits on a new one, and that one is shown.
      c.query(
        `UPDATE work_queue SET gh_state='waiting',pr_number=?2,pr_url=?3,gh_branch=?4,gh_branch_url=?5
          WHERE id=?1`,
      ).run(q.id, step.pr_number, step.pr_url, step.branch, step.branch_url);
      const note =
        r.gh_state === "waiting" && r.pr_number === step.pr_number
          ? null
          : `Waiting on GitHub: pull request #${step.pr_number} ${step.pr_url}, branch ${step.branch}.`;
      return ["queue", q.phase, note];
    }
    case "gh_merged": {
      if (!intent(q)) throw gone();
      c.query(
        "UPDATE work_queue SET phase='done',gh_state='merged',observed_sha=?2,lease_until=NULL WHERE id=?1",
      ).run(q.id, step.base);
      finishTicket(c, t, "done", now);
      const pr = r.pr_number === null ? "The pull request" : `Pull request #${r.pr_number}`;
      return ["done", "done", `Done. ${pr} was merged, observed at ${step.base}.`];
    }
    case "gh_returned": {
      if (!intent(q)) throw gone();
      const person = step.reason === "closed" || step.reason === "required_checks";
      const out = red(c, project, q, t, step.why, person, null, now, true);
      c.query("UPDATE work_queue SET gh_state=?2,gh_why=?3 WHERE id=?1").run(
        q.id,
        returned(step.reason),
        step.why,
      );
      return out;
    }
    case "gh_branch": {
      if (!intent(q)) before(c, q, t);
      c.query(
        `UPDATE work_queue SET phase='done',gh_state='branch',gh_branch=?2,gh_branch_url=?3,
                lease_until=NULL WHERE id=?1`,
      ).run(q.id, step.branch, step.branch_url);
      finishTicket(c, t, "done", now);
      return ["done", "done", `Done. The commit is on branch ${step.branch}: ${step.branch_url}`];
    }
    case "folder_note": {
      if (r.folder_note === step.note) return [t.state, q.phase, null];
      c.query("UPDATE work_queue SET folder_note=?2 WHERE id=?1").run(q.id, step.note);
      return [t.state, q.phase, step.note];
    }
  }
}

/** What Ticket `ticketId`'s latest GitHub landing shows, or null when it had none. */
export const queueGithub = (db: ProjectDb, ticketId: string) =>
  read(db, (c) => githubView(c, ticketId));

function githubView(c: Database, ticketId: string): Record<string, unknown> | null {
  const r = c
    .query<
      {
        id: number;
        gh_state: string | null;
        pr_number: number | null;
        pr_url: string | null;
        gh_branch: string | null;
        gh_branch_url: string | null;
        gh_why: string | null;
        folder_note: string | null;
      },
      [string]
    >(
      `SELECT id,gh_state,pr_number,pr_url,gh_branch,gh_branch_url,gh_why,folder_note FROM work_queue
        WHERE ticket_id=?1 AND (gh_state IS NOT NULL OR folder_note IS NOT NULL)
        ORDER BY id DESC LIMIT 1`,
    )
    .get(ticketId);
  if (r === null) return null;
  return {
    state: r.gh_state,
    pr_number: r.pr_number,
    pr_url: r.pr_url,
    branch: r.gh_branch,
    branch_url: r.gh_branch_url,
    why: r.gh_why,
    folder_note: r.folder_note,
    // How the entry lands (its own mode, else the repository's): tells a wait for checks from a wait for a person.
    landing: queueEffectiveLandingTx(c, r.id),
  };
}
