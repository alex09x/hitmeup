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
import { groups } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";
import { queueEdit } from "./queue-control.ts";
import type { Applied } from "./request-groups-end.ts";
import { attribute, lastLandedTicket, sendBackTx, ticketNamed } from "./request-groups-fix.ts";
import { followUpTx } from "./review-followup.ts";
import { changedTx, requestTx, ticketTx } from "./work.ts";
import { countReviewTx, publishMinorTx, rememberMinorTx } from "./work-review-cap.ts";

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
  review_rev: number;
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
          rev: number;
          diff: string;
          files: string | null;
          oversized: string | null;
        },
        []
      >(
        `SELECT id, code, branch, rev, review_head AS head, review_diff AS diff, review_files AS files,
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
        review_rev: g.rev,
        diff: g.diff,
        requests: reviewRequests(c, g.id),
        tickets: JSON.parse(g.files ?? "[]") as groups.LandedTicket[],
        ...(g.oversized === null ? {} : { oversized_at_base: JSON.parse(g.oversized) as string[] }),
      })),
  );
}

/**
 * The review agent's verdict on the head it was asked about. Critical findings
 * send the group back or ask for a decision. Minor findings become follow-up work
 * while the group proceeds. Stale verdicts and retries change nothing.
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
            rev: number;
            review_passed_at: number | null;
            review_files: string | null;
          },
          [string]
        >(
          "SELECT id,code,state,rev,review_head,review_passed_at,review_files FROM request_groups WHERE code=?1 COLLATE NOCASE",
        )
        .get(code);
      if (g === null) throw new StoreError({ kind: "not_found" });
      const at = now(db);
      if (
        g.state !== "group_review" ||
        g.review_head !== v.head ||
        g.review_passed_at !== null ||
        (v.review_rev !== undefined && g.rev !== v.review_rev)
      )
        return { applied: false, state: g.state };
      if (!groups.ReviewVerdict.safeParse(v).success)
        throw new StoreError({
          kind: "invalid",
          message: "Each group finding needs a valid review severity.",
        });
      const landed = JSON.parse(g.review_files ?? "[]") as groups.LandedTicket[];
      const requests = reviewRequests(tx, g.id);
      const onlyRequest = requests.length === 1 ? requests[0]?.code : undefined;
      const affected = new Map<string, string[]>();
      const last = lastLandedTicket(tx, g.id, landed);
      for (const f of [...v.findings, ...(v.observations ?? [])]) {
        const name = attribute(landed, f.file) ?? (f.severity === "critical" ? last : null);
        const t = name === null ? null : ticketNamed(tx, name);
        const text = f.file === undefined ? f.why : `${f.file}: ${f.why}`;
        if (t !== null) {
          const minor = affected.get(t.id) ?? [];
          if (f.severity === "minor") minor.push(text);
          affected.set(t.id, minor);
          continue;
        }
        if (f.severity !== "minor") continue;
        const parent = onlyRequest;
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
          text,
          actor,
          at,
        );
      }
      for (const [id, minor] of affected) {
        countReviewTx(tx, id);
        rememberMinorTx(tx, id, minor);
        const t = ticketTx(tx, id);
        if (t === null) continue;
        const idle = t.holder === null && t.waits !== "lead";
        const rev = t.rev + Number(idle);
        tx.query("UPDATE work_tickets SET rev=?2, updated_at=?3 WHERE id=?1").run(id, rev, at);
        if (idle) {
          queueEdit(tx, t, false);
          tx.query(
            "UPDATE work_dispatch SET ticket_rev=?2 WHERE ticket_id=?1 AND state='open'",
          ).run(id, rev);
        }
        changedTx(tx, "ticket", id, t.chat_id, t.state, rev, at);
      }
      const critical = v.findings.filter((f) => f.severity === "critical");
      const sent =
        critical.length === 0
          ? []
          : sendBackTx(tx, g, "review", v.head, critical, landed, actor, at);
      for (const [id, minor] of affected) {
        const t = ticketTx(tx, id);
        if (minor.length > 0 && t !== null) publishMinorTx(db, tx, t, actor, at, minor);
      }
      if (
        critical.length === 0 &&
        (v.pass || v.findings.length > 0 || (v.observations?.length ?? 0) > 0)
      ) {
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
      return { applied: true, state: sent.length === 0 ? "waiting_for_person" : "working" };
    }),
  );
}
