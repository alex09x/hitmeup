/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build that ends "already done" goes to Review with its evidence and is no
// failure; met makes the Ticket accepted (not Done), not_met a plain build
// again, counted by the review-return limit. The end is refused where it does
// not belong, and a plain failure still counts as before.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { closeProject, openProject } from "../src/project/index.ts";
import { limitTx } from "../src/project/work-fix-rounds.ts";
import { MAX_FAILED } from "../src/project/work-run-end.ts";
import { workRun } from "../src/project/work-runs.ts";
import {
  alreadyDone,
  claimedDone,
  EVIDENCE,
  MAIN,
  openIntents,
  returns,
  reviewRun,
  settleAt,
} from "./already-done-support.ts";
import { projectBelow } from "./migrate-support.ts";
import { resubmitWorld, sha } from "./resubmit-support.ts";
import { thrown } from "./support.ts";

test("an already-done build goes to Review as its candidate, with no failure counted", () => {
  const w = resubmitWorld();
  w.sql((c) => c.query("UPDATE work_tickets SET failed_runs=2 WHERE id='T1'").run());
  const run = w.claim("build", w.builder);
  w.end(run, w.builder, alreadyDone());
  const t = w.ticket();
  expect([t.state, t.failed_runs, t.candidate_id, t.fix_source_id, t.holder, t.waits]).toEqual([
    "review",
    2,
    run.id,
    null,
    null,
    null,
  ]);
  expect(openIntents(w)).toEqual(["review"]);
  const r = w.run(run.id);
  expect([r.state, r.already_done, r.base_sha, r.head_sha, r.ref_name, r.why]).toEqual([
    "done",
    1,
    MAIN,
    MAIN,
    null,
    null,
  ]);
  expect(r.evidence).toBe(EVIDENCE.trim());
  expect(JSON.parse(r.outcome ?? "{}")).toEqual({ ticket_state: "review", waits: null });
  // The review Run takes it as its candidate.
  expect(reviewRun(w).candidate_id).toBe(run.id);
});

test("met makes an already-done Ticket accepted at the head it was checked at, not Done", () => {
  const w = resubmitWorld();
  const build = claimedDone(w);
  settleAt(w, reviewRun(w), "met");
  const t = w.ticket();
  expect([t.state, t.candidate_id, t.accepted_candidate_id, t.waits]).toEqual([
    "accepted",
    build.id,
    build.id,
    null,
  ]);
  expect(w.run(build.id).head_sha).toBe(MAIN);
  expect(openIntents(w)).toEqual([]);
});

test("not_met returns an already-done Ticket to Ready as a plain build with the reviewer's note", () => {
  const w = resubmitWorld();
  claimedDone(w);
  settleAt(w, reviewRun(w), "not_met");
  const t = w.ticket();
  expect([t.state, t.purpose, t.fix_source_id, t.candidate_id, t.accepted_candidate_id]).toEqual([
    "ready",
    "build",
    null,
    null,
    null,
  ]);
  expect([t.fix_round, returns(w)]).toEqual([0, 1]);
  expect(t.note).toContain("did not confirm that this is already done");
  expect(t.note).toContain("c1: The heading is not on main");
  expect(openIntents(w)).toEqual(["build"]);
  // The next build is a build: it may end already done again, or with a result.
  const next = w.claim("build", w.builder);
  expect(next.purpose).toBe("build");
});

test("each claim a review does not confirm counts against the review-return limit", () => {
  const w = resubmitWorld();
  const limit = w.sql((c) => limitTx(c));
  for (let i = 1; i <= limit; i += 1) {
    claimedDone(w);
    settleAt(w, reviewRun(w), "not_met");
    expect([w.ticket().state, returns(w)]).toEqual(["ready", i]);
  }
  claimedDone(w);
  settleAt(w, reviewRun(w), "not_met");
  const t = w.ticket();
  expect(t.state).toBe("review");
  expect(t.waits).not.toBeNull();
  expect(returns(w)).toBe(limit + 1);
});

test("already_done is refused on review and fix Runs and leaves them as they were", () => {
  const w = resubmitWorld();
  claimedDone(w);
  const review = reviewRun(w);
  const before = w.ticket();
  expect(thrown(() => w.end(review, w.reviewer, alreadyDone())).kind).toBe("work_rule");
  expect(w.ticket()).toEqual(before);
  expect(w.run(review.id).state).toBe("claimed");

  const v = resubmitWorld();
  v.built();
  v.reviewed("not_met");
  const fix = v.fix();
  const held = v.ticket();
  expect(thrown(() => v.end(fix, v.builder, alreadyDone())).kind).toBe("work_rule");
  expect(v.ticket()).toEqual(held);
  expect(v.run(fix.id).state).toBe("claimed");
});

test("already_done needs non-empty, bounded evidence and a full head sha", () => {
  const w = resubmitWorld();
  const run = w.claim("build", w.builder);
  const before = w.ticket();
  for (const bad of [
    alreadyDone(MAIN, ""),
    alreadyDone(MAIN, " \n\t "),
    alreadyDone(MAIN, "x".repeat(8001)),
    alreadyDone("abc123"),
    alreadyDone(sha("g")),
  ]) {
    expect(
      thrown(() => w.end(run, w.builder, bad, `k-${bad.head_sha}-${bad.evidence.length}`)).kind,
    ).toBe("invalid");
  }
  expect(w.ticket()).toEqual(before);
  expect(w.run(run.id).state).toBe("claimed");
  // Evidence at the bound is taken.
  w.end(run, w.builder, alreadyDone(MAIN, "y".repeat(8000)));
  expect(w.ticket().state).toBe("review");
});

test("a plain failed end still counts, and three in a row make the Ticket wait for the lead", () => {
  const w = resubmitWorld();
  for (let i = 1; i <= MAX_FAILED; i += 1) {
    const run = w.claim("build", w.builder);
    w.end(run, w.builder, { kind: "failed", why: "the agent changed nothing" });
    expect(w.ticket().failed_runs).toBe(i);
    expect(w.run(run.id).already_done).toBe(0);
  }
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["ready", "lead"]);
});

test("the migration upgrades an existing project: its Runs are not already done", () => {
  const path = projectBelow(124, (c: Database) => {
    c.run("PRAGMA foreign_keys=OFF");
    // The parents of the Run, so that a later migration that rebuilds a table finds no dangling key.
    c.run(`
      INSERT INTO principals(id,name,kind,account_id,role,created_at)
        VALUES('A','alex','human','ACCOUNT','owner',1);
      INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
        VALUES('R1','site','Landing','building','P','M1','A',1,1);
      INSERT INTO work_tickets(id,request_id,n,title,state,waits,thread_id,created_by,created_at,updated_at)
        VALUES('T1','R1',1,'Ticket','ready',NULL,'M2','A',1,1);`);
    c.run(
      `INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
         ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
         claim_key,created_at)
       VALUES ('OLD','T1','build',1,'A','S','D','plain',1,1,'app','/srv/app.git','main','web',1,
         'done',0,'k',1)`,
    );
  });
  const before = new Database(path);
  try {
    const cols = before.query<{ name: string }, []>("PRAGMA table_info(work_runs)").all();
    expect(cols.some((x) => x.name === "already_done")).toBe(false);
  } finally {
    before.close();
  }
  const db = openProject(path);
  try {
    const old = workRun(db, "OLD");
    expect([old?.already_done, old?.evidence, old?.state]).toEqual([0, null, "done"]);
  } finally {
    closeProject(db);
  }
});
