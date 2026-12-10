/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project with a plannable draft and a reviewer, for the plan review tests.

import { StoreError } from "../src/error.ts";
import { type By, workRequest } from "../src/project/work.ts";
import { workPlanReviewClaim } from "../src/project/work-plan-review.ts";
import {
  type PlanReviewEnd,
  type PlanReviewReply,
  workPlanReviewEnd,
} from "../src/project/work-plan-review-end.ts";
import { lineIn } from "./board-support.ts";
import { resubmitWorld, type World } from "./resubmit-support.ts";

export type Who = ReturnType<World["who"]>;

export const digest = (s: string) => new TextEncoder().encode(s);
export const by = (agent: string): By => ({ actor: agent, role: null, now: 0 });

const PLAN = JSON.stringify([
  {
    title: "Write the page",
    text: "One page.",
    criteria: ["index.html opens"],
    profile: "web",
    blocked_by: [],
  },
  {
    title: "Add the style",
    text: "A sheet.",
    criteria: ["the page is styled"],
    profile: "web",
    blocked_by: [1],
  },
]);
const PROFILES = '[{"name":"web","rev":1,"sha256":"abc"}]';

/** The kind of the store error `f` throws. */
export function refusal(f: () => unknown): string | undefined {
  try {
    f();
  } catch (e) {
    return e instanceof StoreError ? e.kind : String(e);
  }
  return undefined;
}

/** A project with one repository and profile, and a planner (codex) and a reviewer (claude). */
export function world(): { w: World; planner: Who; reviewer: Who } {
  const w = resubmitWorld();
  w.sql((c) => {
    c.run(
      "INSERT INTO work_repos(name,url,base,set_by,set_at) VALUES ('app','/srv/app.git','main','O',1)",
    );
    c.run(
      "INSERT INTO work_profiles(name,rev,repo,checks,timeout_s,sha256,set_by,set_at) VALUES ('web',1,'app','[]',60,'abc','O',1)",
    );
  });
  return { w, planner: w.builder, reviewer: w.reviewer };
}

/** Sessions that outlive the long clocks a lease test sets. */
export const longSessions = (w: World) =>
  w.sql((c) => c.run("UPDATE sessions SET token_expires_at=1000000000000"));

/** Request `id` in Shaping with a spec and a draft of two Tickets, as the planner's Shape Run left it. */
export function draft(w: World, id: string, planner: Who): string {
  const r = w.b.spec(w.b.moved(w.b.request(id, `c-${id}`), "shaping"), "Goal: one page.");
  w.sql((c) => {
    c.query("INSERT INTO work_shapes(request_id,status,plan) VALUES (?1,'draft',?2)").run(id, PLAN);
    c.query(
      `INSERT INTO work_shape_runs(id,request_id,request_rev,agent_id,device_id,lease_until,state,
               repo,url,base,profiles,claim_key,claim_digest,outcome)
         VALUES (?1,?2,?3,?4,?5,1,'done','app','/srv/app.git','main',?6,?7,?8,'{"shape":"draft"}')`,
    ).run(`SH-${id}`, id, r.rev, planner.agent, planner.device, PROFILES, `sk-${id}`, digest(id));
    c.query(
      `INSERT INTO work_sources(run_id,item_kind,item_id,agent_id,device_id,mode,family,created_at)
         VALUES (?1,'request',?2,?3,?4,'isolated',?5,1)`,
    ).run(`SH-${id}`, id, planner.agent, planner.device, planner.family);
  });
  return id;
}

export const rev = (w: World, id: string): number => workRequest(w.db, id)?.rev ?? -1;

/** Claim the review `rid` of Request `id` as `who`; its fence. */
export function claim(w: World, id: string, rid: string, who: Who): number {
  const got = workPlanReviewClaim(w.db, id, rev(w, id), by(who.agent), {
    id: rid,
    key: `key-${rid}`,
    digest: digest(rid),
    session: who.session,
  });
  if (got === null) throw new Error(`review ${rid} was not claimed`);
  return got.review.fence;
}

export function reply(w: World, id: string, who: Who, key: string, d = key): PlanReviewReply {
  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  return {
    key,
    digest: digest(d),
    session: who.session,
    post: lineIn(r.chat_id, `L-${key}`, r.thread_id, 5),
    max: 4096,
  };
}

/** Claim a review and end it as `end`. */
export function review(w: World, id: string, rid: string, who: Who, end: PlanReviewEnd): string {
  const fence = claim(w, id, rid, who);
  return workPlanReviewEnd(w.db, rid, fence, by(who.agent), reply(w, id, who, `end-${rid}`), end);
}

export const journal = (w: World, id: string, op: string) =>
  w.sql((c) =>
    c
      .query<{ actor_id: string; note: string | null; to_state: string }, [string, string]>(
        "SELECT actor_id,note,to_state FROM work_log WHERE item_kind='request' AND item_id=?1 AND op=?2 ORDER BY seq",
      )
      .all(id, op),
  );

export const QUESTION = {
  text: "Which database holds the pages?",
  options: ["SQLite file", "Postgres server", "Plain files"],
  recommended: 1,
  why: "The Request names no storage and the rules do not say.",
};

/** The next draft of Request `id`, as a new Shape Run leaves it. */
export function redraft(w: World, id: string): void {
  w.sql((c) => {
    c.query("UPDATE work_requests SET spec_rev=spec_rev+1, rev=rev+1 WHERE id=?1").run(id);
    c.query("UPDATE work_shapes SET status='draft' WHERE request_id=?1").run(id);
  });
}
