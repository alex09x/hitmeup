/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a group (no Rust counterpart). When every Request of a working
// group is done (and every fix sent back to it has landed again) the group
// goes through, in this order:
//   group_review: the Queue reads the whole group branch against the base and
//     reports the diff; the review agent judges it; only a review that passed
//     lets the Queue open the group's one PR;
//   full_test: the PR is open and the project's CI runs on its head (with the
//     setting `group_full_test` off, or with every Ticket of the group on a
//     profile with no checks, this step is skipped: there is nothing to run);
//   merging: the Queue merges the PR once; then closes the group's issues;
//   done: merged, and every issue closed; with release rules the group is
//     `releasing` first (request-groups-release.ts).
// A problem of the review or the CI sends the group back to `working` with a
// fix on the Ticket it concerns (request-groups-fix.ts). Every step is
// recorded before the next is asked for, and every report names the head it
// is about, so a restart at any point repeats a step and changes nothing.

import type { Database } from "bun:sqlite";
import { DEFAULT_LANDING, type groups, type LandingMode } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { groupRepoTx } from "./request-groups-branch.ts";
import { attribute, type Problem, sendBackTx } from "./request-groups-fix.ts";
import { finishTx } from "./request-groups-release.ts";
import { sweepWaits } from "./request-groups-wait.ts";
import { projectSettings } from "./settings.ts";

/** What the Queue is asked to do next for a group. */
export type EndAction = "diff" | "pr" | "ci" | "merge" | "close_issues";

export interface EndJob {
  code: string;
  branch: string;
  action: EndAction;
  /** The group branch head the step is about (all but `diff`). */
  head: string | null;
  pr_number: number | null;
  /** `diff`: the landing commits of the group's Tickets, oldest first. */
  landed: { ticket: string; old: string; head: string }[];
  requests: { code: string; title: string; issue_number: number | null }[];
  /** `close_issues`: the issues still open on GitHub. */
  issues: number[];
  /** The repository's landing mode: a person merges for `pr_person`. */
  landing: LandingMode;
}

interface G {
  id: string;
  code: string;
  state: string;
  branch: string;
  review_head: string | null;
  review_files: string | null;
  review_passed_at: number | null;
  pr_number: number | null;
  ci_green_at: number | null;
  merged_at: number | null;
}

const COLS = `id, code, state, branch, review_head, review_files, review_passed_at, pr_number,
  ci_green_at, merged_at`;

const rule = (message: string) => new StoreError({ kind: "work_rule", message });

const sameRepo = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

const outstanding = (c: Database, groupId: string): number[] =>
  c
    .query<{ n: number }, [string]>(
      `SELECT r.issue_number AS n FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
        WHERE i.group_id=?1 AND r.issue_number IS NOT NULL AND i.issue_closed_at IS NULL
          AND r.state='done' ORDER BY i.position`,
    )
    .all(groupId)
    .map((x) => x.n);

/**
 * Whether the PR of group `groupId` waits for a full test: the setting is on and
 * some done Ticket of the group has a profile with checks. A group whose Tickets
 * all have a profile with no checks has no test to run.
 */
function needsFullTest(c: Database, groupId: string, setting: boolean): boolean {
  if (!setting) return false;
  const n = c
    .query<{ total: number; bare: number }, [string]>(
      `SELECT count(*) AS total, coalesce(sum(p.checks='[]'), 0) AS bare
         FROM request_group_items i
         JOIN work_tickets t ON t.request_id=i.request_id AND t.state='done'
         JOIN work_profiles p ON p.name=t.profile
          AND p.rev=(SELECT max(rev) FROM work_profiles WHERE name=t.profile)
        WHERE i.group_id=?1`,
    )
    .get(groupId);
  return n === null || n.total === 0 || n.bare < n.total;
}

/** Fixes whose Ticket is done again have landed. */
function landFixesTx(c: Database, at: number): void {
  c.query(
    `UPDATE request_group_fixes SET landed_at=?1 WHERE landed_at IS NULL
        AND EXISTS (SELECT 1 FROM work_tickets t WHERE t.id=ticket_id AND t.state='done')`,
  ).run(at);
}

// A merged group with every issue closed ends: its release when the rules define one, else done.
const doneTx = finishTx;

/**
 * Move the groups whose turn has come: a working group whose Requests are all
 * done (one at least) and whose fixes have all landed goes to its review; a
 * merged group with no issue left to close is done. How many changed.
 */
export function sweepEnds(db: ProjectDb): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const at = now(db);
      landFixesTx(tx, at);
      // A group waits while one of its Tickets waits for a person, and goes on when none does.
      let n = sweepWaits(tx, at);
      const working = tx
        .query<{ id: string }, []>(
          "SELECT id FROM request_groups WHERE state='working' AND branch_made_at IS NOT NULL ORDER BY seq",
        )
        .all();
      for (const { id } of working) {
        const s = tx
          .query<{ open: number; done: number; fixes: number }, [string]>(
            `SELECT (SELECT count(*) FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
                      WHERE i.group_id=?1 AND r.state NOT IN ('done','cancelled')) AS open,
                    (SELECT count(*) FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
                      WHERE i.group_id=?1 AND r.state='done') AS done,
                    (SELECT count(*) FROM request_group_fixes WHERE group_id=?1 AND landed_at IS NULL) AS fixes`,
          )
          .get(id);
        if (s === null || s.open > 0 || s.done === 0 || s.fixes > 0) continue;
        tx.query(
          `UPDATE request_groups SET state='group_review', review_head=NULL, review_diff=NULL,
                  review_files=NULL, review_passed_at=NULL, ci_green_at=NULL, end_note=NULL,
                  rev=rev+1, updated_at=?2 WHERE id=?1`,
        ).run(id, at);
        n++;
      }
      for (const g of tx
        .query<{ id: string }, []>(
          "SELECT id FROM request_groups WHERE state='merging' AND merged_at IS NOT NULL",
        )
        .all()) {
        if (outstanding(tx, g.id).length === 0) {
          doneTx(tx, g.id, at);
          n++;
        }
      }
      return n;
    }),
  );
}

const requestsOf = (c: Database, groupId: string): EndJob["requests"] =>
  c
    .query<EndJob["requests"][number], [string]>(
      `SELECT r.code AS code, r.title AS title, r.issue_number AS issue_number
         FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
        WHERE i.group_id=?1 ORDER BY i.position`,
    )
    .all(groupId);

const landedOf = (c: Database, branch: string): EndJob["landed"] =>
  c
    .query<EndJob["landed"][number], [string]>(
      `SELECT r.code || '#' || t.n AS ticket, q.old_sha AS old, q.head_sha AS head
         FROM work_queue q JOIN work_tickets t ON t.id=q.ticket_id JOIN work_requests r ON r.id=t.request_id
        WHERE q.group_branch=?1 AND q.phase='done' AND q.old_sha IS NOT NULL AND q.head_sha IS NOT NULL
        ORDER BY q.id`,
    )
    .all(branch);

/** What each started group of repository `repo` needs from its Queue now (the Queue acts; the agent's turn is not listed). */
export function endJobs(db: ProjectDb, repo: string): EndJob[] {
  return read(db, (c) => {
    const landing =
      c
        .query<{ landing: LandingMode | null }, [string]>(
          "SELECT landing FROM work_repos WHERE name=?1 COLLATE NOCASE",
        )
        .get(repo)?.landing ?? DEFAULT_LANDING;
    const out: EndJob[] = [];
    const list = c
      .query<G, []>(
        `SELECT ${COLS} FROM request_groups
          WHERE state IN ('group_review','full_test','merging') AND branch IS NOT NULL ORDER BY seq`,
      )
      .all();
    for (const g of list) {
      if (!sameRepo(groupRepoTx(c, g.id), repo)) continue;
      let action: EndAction | null = null;
      let issues: number[] = [];
      if (g.state === "group_review") {
        if (g.review_head === null) action = "diff";
        else if (g.review_passed_at !== null) action = "pr";
      } else if (g.state === "full_test") action = "ci";
      else if (g.merged_at === null) action = "merge";
      else {
        issues = outstanding(c, g.id);
        if (issues.length > 0) action = "close_issues";
      }
      if (action === null) continue;
      const branch = g.branch;
      out.push({
        code: g.code,
        branch,
        action,
        head: g.review_head,
        pr_number: g.pr_number,
        landed: action === "diff" ? landedOf(c, branch) : [],
        requests: requestsOf(c, g.id),
        issues,
        landing: landing ?? DEFAULT_LANDING,
      });
    }
    return out;
  });
}

/** What a report did. */
export interface Applied {
  /** False when the report was one already made (or stale) and changed nothing. */
  applied: boolean;
  state: string;
}

/**
 * The Queue of repository `repo` reports a step of group `code`. A step that
 * is out of order is refused (`work_rule`); one already recorded, or about a
 * head that is no longer the group's, changes nothing.
 */
export function endReport(
  db: ProjectDb,
  repo: string,
  code: string,
  report: groups.EndReport,
  actor: string,
): Applied {
  const setting = projectSettings(db).group_full_test;
  return write(db, (c) =>
    immediate(c, (tx) => {
      const g = tx
        .query<G, [string]>(`SELECT ${COLS} FROM request_groups WHERE code=?1 COLLATE NOCASE`)
        .get(code);
      if (g === null || !sameRepo(groupRepoTx(tx, g.id), repo))
        throw new StoreError({ kind: "not_found" });
      const at = now(db);
      const full = needsFullTest(tx, g.id, setting);
      const no = (): Applied => ({ applied: false, state: g.state });
      const stateNow = (): Applied => ({
        applied: true,
        state:
          tx
            .query<{ s: string }, [string]>("SELECT state AS s FROM request_groups WHERE id=?1")
            .get(g.id)?.s ?? g.state,
      });
      const bump = (set: string, ...args: (string | number | null)[]): Applied => {
        tx.query(`UPDATE request_groups SET ${set}, rev=rev+1, updated_at=?1 WHERE id=?2`).run(
          at,
          g.id,
          ...args,
        );
        return stateNow();
      };
      switch (report.kind) {
        case "diff": {
          if (g.state !== "group_review") return no();
          if (g.review_head === report.head) return no();
          return bump(
            "review_head=?3, review_diff=?4, review_files=?5, review_passed_at=NULL",
            report.head,
            report.diff,
            JSON.stringify(report.tickets),
          );
        }
        case "pr": {
          if (g.state !== "group_review" && g.review_head === report.head && g.pr_number !== null)
            return no();
          if (g.state !== "group_review" || g.review_passed_at === null)
            throw rule("The group's PR opens only after its review passed.");
          if (g.review_head !== report.head) return no();
          return bump(
            `pr_number=?3, pr_url=?4, state=${full ? "'full_test'" : "'merging'"}`,
            report.number,
            report.url,
          );
        }
        case "ci_green": {
          if (g.state !== "full_test" || g.review_head !== report.head) return no();
          return bump("state='merging', ci_green_at=?1");
        }
        case "ci_red": {
          if (g.state !== "full_test" || g.review_head !== report.head) return no();
          const landed = JSON.parse(g.review_files ?? "[]") as groups.LandedTicket[];
          // The paths the failure names that a Ticket touched; none: the failure has no known owner.
          const named = report.files.filter((f) => attribute(landed, f) !== null);
          const rest = report.files.filter((f) => attribute(landed, f) === null);
          const problems: Problem[] = named.map((file) => ({ file, why: report.why }));
          // What no Ticket owns goes to the group's last Request, for a person to see.
          if (named.length === 0 || rest.length > 0)
            problems.push({
              why:
                rest.length === 0
                  ? report.why
                  : `${report.why} (not attributable: ${rest.join(", ")})`,
            });
          sendBackTx(tx, g, "ci", report.head, problems, landed, actor, at);
          return { applied: true, state: "working" };
        }
        case "stopped": {
          if (g.merged_at !== null || (g.state !== "full_test" && g.state !== "merging"))
            return no();
          return bump("state='waiting_for_person', end_note=?3", report.why);
        }
        case "merged": {
          if (g.merged_at !== null) return no();
          if (g.state !== "merging")
            throw rule("The group is merged only after its checks passed.");
          if (full && g.ci_green_at === null)
            throw rule("The group is merged only after the CI of its PR is green.");
          bump("merged_at=?1, merge_sha=?3", report.sha);
          if (outstanding(tx, g.id).length === 0) doneTx(tx, g.id, at);
          return stateNow();
        }
        case "issue_closed": {
          if (g.merged_at === null) throw rule("An issue is closed only after the group's merge.");
          tx.query(
            `UPDATE request_group_items SET issue_closed_at=coalesce(issue_closed_at, ?3)
              WHERE group_id=?1 AND request_id IN (SELECT id FROM work_requests WHERE issue_number=?2)`,
          ).run(g.id, report.number, at);
          if (outstanding(tx, g.id).length === 0) doneTx(tx, g.id, at);
          return stateNow();
        }
      }
    }),
  );
}

/** A group whose whole diff waits for the review agent. */
export interface ReviewJob {
  code: string;
  branch: string;
  head: string;
  diff: string;
  requests: { code: string; title: string; issue_number: number | null }[];
  tickets: groups.LandedTicket[];
}

/** The groups of the project waiting for a review verdict. */
export function reviewJobs(db: ProjectDb): ReviewJob[] {
  return read(db, (c) =>
    c
      .query<
        {
          id: string;
          code: string;
          branch: string;
          head: string;
          diff: string;
          files: string | null;
        },
        []
      >(
        `SELECT id, code, branch, review_head AS head, review_diff AS diff, review_files AS files
           FROM request_groups
          WHERE state='group_review' AND review_head IS NOT NULL AND review_passed_at IS NULL
          ORDER BY seq`,
      )
      .all()
      .map((g) => ({
        code: g.code,
        branch: g.branch,
        head: g.head,
        diff: g.diff,
        requests: requestsOf(c, g.id),
        tickets: JSON.parse(g.files ?? "[]") as groups.LandedTicket[],
      })),
  );
}

/**
 * The review agent's verdict on the head it was asked about. A pass lets the
 * Queue open the PR; findings send the group back (to the Tickets they
 * concern). A verdict about another head, or a second one, changes nothing.
 */
export function reviewVerdict(
  db: ProjectDb,
  code: string,
  v: groups.ReviewVerdict,
  actor: string,
): Applied {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const g = tx
        .query<G, [string]>(`SELECT ${COLS} FROM request_groups WHERE code=?1 COLLATE NOCASE`)
        .get(code);
      if (g === null) throw new StoreError({ kind: "not_found" });
      const at = now(db);
      if (g.state !== "group_review" || g.review_head !== v.head || g.review_passed_at !== null)
        return { applied: false, state: g.state };
      if (v.pass && v.findings.length === 0) {
        tx.query(
          "UPDATE request_groups SET review_passed_at=?2, rev=rev+1, updated_at=?2 WHERE id=?1",
        ).run(g.id, at);
        return { applied: true, state: g.state };
      }
      const landed = JSON.parse(g.review_files ?? "[]") as groups.LandedTicket[];
      const problems: Problem[] =
        v.findings.length === 0
          ? [{ why: "The review did not pass." }]
          : v.findings.map((f) => ({ file: f.file, why: f.why }));
      sendBackTx(tx, g, "review", v.head, problems, landed, actor, at);
      return { applied: true, state: "working" };
    }),
  );
}
