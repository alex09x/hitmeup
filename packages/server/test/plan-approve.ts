/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fake plan reviewer for tests that need a Request's draft approved with no
// person acting. The server has no route for the plan review yet, so the
// reviewer agent (another model family than the planner, with the reviewer
// role and a seat) claims and ends its plan review through the store, as the
// route will.

import { read, write } from "@hitmeup/store/src/conn.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import type { Post } from "@hitmeup/store/src/project/work.ts";
import { workPlanReviewClaim } from "@hitmeup/store/src/project/work-plan-review.ts";
import { workPlanReviewEnd } from "@hitmeup/store/src/project/work-plan-review-end.ts";

const bytes = (s: string) => new TextEncoder().encode(s);

/** The line template of a Request's thread, sent by `sender`, for the reviewer's note. */
function lineTemplate(chat: string, thread: string, id: string, sender: string): Post {
  return {
    msg: {
      id,
      chat_kind: "group",
      chat_id: chat,
      thread_id: thread,
      reply_to: thread,
      sender_id: sender,
      kind: "event",
      body: "",
      selectors: "{}",
      refs: null,
      hops: 0,
      priority: "normal",
      deliver_by: null,
      created_at: Date.now(),
      session_id: null,
      attachments: [],
      expires_at: null,
      collect_until: null,
      remote_targets: [],
      directory: null,
      authority: null,
    },
    recipients: [],
    limits: { fanout: 100, inbox_wake: 100, urgent_reserve: 0, sender_rate: null },
  };
}

/**
 * Agent `reviewer` claims the plan review of Request `code` and approves the
 * plan with `why`: the Request's outcome (JSON). It throws when the plan is
 * not waiting for a review, or the reviewer may not review it.
 */
export function approvePlan(db: ProjectDb, code: string, reviewer: string, why: string): string {
  const ids = read(db, (c) => ({
    agent: c
      .query<{ id: string }, [string]>("SELECT id FROM principals WHERE name=?1")
      .get(reviewer),
    device: c
      .query<{ device_id: string }, [string]>(
        "SELECT d.device_id AS device_id FROM work_runners d JOIN principals p ON p.id=d.agent_id WHERE p.name=?1 AND d.revoked_at IS NULL",
      )
      .get(reviewer),
    request: c
      .query<{ id: string; rev: number; chat_id: string; thread_id: string }, [string]>(
        "SELECT id,rev,chat_id,thread_id FROM work_requests WHERE code=?1",
      )
      .get(code),
  }));
  if (ids.agent === null || ids.device === null || ids.request === null)
    throw new Error(`no reviewer ${reviewer} or Request ${code}`);
  const session = `PS-${code}`;
  write(db, (c) =>
    c
      .query(
        "INSERT INTO sessions(id,agent_id,device_id,label,token_hash,generation,started_at,token_expires_at) VALUES (?1,?2,?3,'plan-review',?4,1,1,9000000000000000)",
      )
      .run(session, ids.agent?.id ?? "", ids.device?.device_id ?? "", new Uint8Array(32).fill(7)),
  );
  const by = { actor: ids.agent.id, role: null, now: 0 };
  const id = `PR-${code}`;
  const got = workPlanReviewClaim(db, ids.request.id, ids.request.rev, by, {
    id,
    key: `claim-${id}`,
    digest: bytes(id),
    session,
  });
  if (got === null) throw new Error(`the plan of ${code} does not wait for a review`);
  const outcome = workPlanReviewEnd(
    db,
    id,
    got.review.fence,
    by,
    {
      key: `end-${id}`,
      digest: bytes(`end-${id}`),
      session,
      post: lineTemplate(ids.request.chat_id, ids.request.thread_id, `PL-${code}`, ids.agent.id),
      max: 4096,
    },
    { kind: "approve", why },
  );
  if ((JSON.parse(outcome) as { request_state: string }).request_state !== "building")
    throw new Error(`the plan of ${code} was not accepted: ${outcome}`);
  return outcome;
}
