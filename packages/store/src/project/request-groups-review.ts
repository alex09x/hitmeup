/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Database } from "bun:sqlite";
import type { groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import type { Applied } from "./request-groups-end.ts";
import { attribute, sendBackTx, ticketNamed } from "./request-groups-fix.ts";
import { followUpTx } from "./review-followup.ts";
import { requestTx } from "./work.ts";

export const reviewRequests = (c: Database, groupId: string): ReviewJob["requests"] =>
  c
    .query<ReviewJob["requests"][number], [string]>(
      `SELECT r.code AS code, r.title AS title, r.issue_number AS issue_number
         FROM request_group_items i JOIN work_requests r ON r.id=i.request_id
        WHERE i.group_id=?1 ORDER BY i.position`,
    )
    .all(groupId);

/** A group whose whole diff waits for the review agent. */
export interface ReviewJob {
  code: string;
  branch: string;
  head: string;
  diff: string;
  requests: { code: string; title: string; issue_number: number | null }[];
  tickets: groups.LandedTicket[];
  oversized_at_base?: string[];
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
          oversized: string | null;
        },
        []
      >(
        `SELECT id, code, branch, review_head AS head, review_diff AS diff, review_files AS files,
                review_oversized_at_base AS oversized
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
        requests: reviewRequests(c, g.id),
        tickets: JSON.parse(g.files ?? "[]") as groups.LandedTicket[],
        ...(g.oversized === null ? {} : { oversized_at_base: JSON.parse(g.oversized) as string[] }),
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
        .query<
          {
            id: string;
            code: string;
            state: string;
            review_head: string;
            review_passed_at: number | null;
            review_files: string | null;
          },
          [string]
        >(
          "SELECT id,code,state,review_head,review_passed_at,review_files FROM request_groups WHERE code=?1 COLLATE NOCASE",
        )
        .get(code);
      if (g === null) throw new StoreError({ kind: "not_found" });
      const at = now(db);
      if (g.state !== "group_review" || g.review_head !== v.head || g.review_passed_at !== null)
        return { applied: false, state: g.state };
      const landed = JSON.parse(g.review_files ?? "[]") as groups.LandedTicket[];
      const requests = reviewRequests(tx, g.id);
      const onlyRequest = requests.length === 1 ? requests[0]?.code : undefined;
      for (const f of v.observations ?? []) {
        const name = attribute(landed, f.file);
        const parent = name === null ? onlyRequest : ticketNamed(tx, name)?.request_id;
        const r = requestTx(tx, parent ?? requests[0]?.code ?? "");
        followUpTx(
          db,
          tx,
          {
            key: `group:${g.id}:${v.head}`,
            label: `group ${g.code}`,
            request: parent ?? null,
            chat: r?.chat_id ?? db.projectId,
          },
          f.file === undefined ? f.why : `${f.file}: ${f.why}`,
          actor,
          at,
        );
      }
      if (v.findings.length === 0 && (v.pass || (v.observations?.length ?? 0) > 0)) {
        tx.query(
          "UPDATE request_groups SET review_passed_at=?2, rev=rev+1, updated_at=?2 WHERE id=?1",
        ).run(g.id, at);
        return { applied: true, state: g.state };
      }
      if (v.findings.length === 0)
        throw new StoreError({
          kind: "work_rule",
          message: "A review that did not pass names no finding.",
        });
      const sent = sendBackTx(tx, g, "review", v.head, v.findings, landed, actor, at);
      return { applied: true, state: sent.length === 0 ? "waiting_for_person" : "working" };
    }),
  );
}
