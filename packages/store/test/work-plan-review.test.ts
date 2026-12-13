/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Plan review Runs: the drafts that wait for a review, who may claim one,
// renewal and expiry of its lease, and the table's migration.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { StoreError } from "../src/error.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { setProjectSetting } from "../src/project/settings.ts";
import { type By, workRequest } from "../src/project/work.ts";
import {
  PLAN_REVIEW_LEASE_MS,
  type PlanReviewClaim,
  workPlanReview,
  workPlanReviewClaim,
  workPlanReviewClaimAgain,
  workPlanReviewExpire,
  workPlanReviewOverdue,
  workPlanReviewPending,
  workPlanReviewRenew,
} from "../src/project/work-plan-review.ts";
import { PROJECT } from "../src/schema/index.ts";
import { projectBelow } from "./migrate-support.ts";
import { resubmitWorld, type World } from "./resubmit-support.ts";

type Who = ReturnType<World["who"]>;

const digest = (s: string) => new TextEncoder().encode(s);
const by = (w: Who): By => ({ actor: w.agent, role: null, now: 0 });
const ask = (id: string, w: Who): PlanReviewClaim => ({
  id,
  key: `key-${id}`,
  digest: digest(id),
  session: w.session,
});

/** The kind of the store error `f` throws. */
function refusal(f: () => unknown): string | undefined {
  try {
    f();
  } catch (e) {
    return e instanceof StoreError ? e.kind : String(e);
  }
  return undefined;
}

/** A Request in Shaping with a written spec and a draft plan its Shape Run `planner` wrote. */
function draft(w: World, id: string, planner: Who, family = planner.family): string {
  const r = w.b.spec(w.b.moved(w.b.request(id, `c-${id}`), "shaping"), "Goal: one page.");
  w.sql((c) => {
    c.query("INSERT INTO work_shapes(request_id,status,plan) VALUES (?1,'draft','[]')").run(id);
    c.query(
      `INSERT INTO work_shape_runs(id,request_id,request_rev,agent_id,device_id,lease_until,state,
               repo,url,base,profiles,claim_key,claim_digest,outcome)
         VALUES (?1,?2,?3,?4,?5,1,'done','app','/srv/app.git','main','[]',?6,?7,'{"shape":"draft"}')`,
    ).run(`SH-${id}`, id, r.rev, planner.agent, planner.device, `sk-${id}`, digest(id));
    c.query(
      `INSERT INTO work_sources(run_id,item_kind,item_id,agent_id,device_id,mode,family,created_at)
         VALUES (?1,'request',?2,?3,?4,'isolated',?5,1)`,
    ).run(`SH-${id}`, id, planner.agent, planner.device, family);
  });
  return id;
}

function world() {
  const w = resubmitWorld();
  // The planner is a builder-role agent of family codex; it plans, it does not review.
  return { w, planner: w.builder, reviewer: w.reviewer };
}

const ids = (w: World) => workPlanReviewPending(w.db).map((r) => r.id);

test("a draft waits for a plan review unless a person must approve it, it is cancelled or the project wants a person", () => {
  const { w, planner } = world();
  const auto = draft(w, "RA", planner);
  const foreign = draft(w, "RB", planner);
  const cancelling = draft(w, "RC", planner);
  const asking = w.b.request("RD", "c-RD");
  w.b.spec(w.b.moved(asking, "shaping"), "Goal: one page.");
  w.sql((c) => {
    c.query("INSERT INTO work_shapes(request_id,status) VALUES ('RD','ready')").run();
    c.query("UPDATE work_requests SET approval='pending' WHERE id=?1").run(foreign);
    c.query("UPDATE work_requests SET cancel_pending=1 WHERE id=?1").run(cancelling);
  });
  // Only the plain draft: not the one pending approval, the cancelling one, or one not drafted yet.
  expect(ids(w)).toEqual([auto]);

  setProjectSetting(w.db, "plan_approval", "person", "O");
  expect(ids(w)).toEqual([]);
});

test("claim refuses the planner's family and the planner itself, and takes another family", () => {
  const { w, planner, reviewer } = world();
  const same = w.who("REV2", "reviewer", "codex", 3);
  draft(w, "RA", planner);

  expect(
    refusal(() => workPlanReviewClaim(w.db, "RA", rev(w, "RA"), by(same), ask("X1", same))),
  ).toBe("work_rule");
  expect(workPlanReview(w.db, "X1")).toBeNull();

  // The planner's own agent, whatever family it is enrolled with now, is refused too.
  draft(w, "RB", reviewer, "codex");
  expect(
    refusal(() => workPlanReviewClaim(w.db, "RB", rev(w, "RB"), by(reviewer), ask("X2", reviewer))),
  ).toBe("work_rule");

  const got = workPlanReviewClaim(w.db, "RA", rev(w, "RA"), by(reviewer), ask("P1", reviewer));
  expect(got?.review).toMatchObject({
    id: "P1",
    request_id: "RA",
    spec_rev: 1,
    round: 1,
    state: "running",
    agent_id: "REV",
    family: "claude",
    fence: rev(w, "RA"),
  });
  expect(got?.shape.status).toBe("draft");

  // While the lease runs, the draft is not offered again, to anyone.
  const other = w.who("REV3", "reviewer", "claude", 4);
  expect(workPlanReviewClaim(w.db, "RA", rev(w, "RA"), by(other), ask("P2", other))).toBeNull();
  expect(workPlanReview(w.db, "P2")).toBeNull();
  expect(ids(w)).toEqual(["RB"]);

  // The same claim repeated gives the same Run; its key used for another claim is refused.
  const again = workPlanReviewClaimAgain(
    w.db,
    by(reviewer),
    reviewer.session,
    "key-P1",
    digest("P1"),
  );
  expect(again?.review.id).toBe("P1");
  expect(
    refusal(() =>
      workPlanReviewClaimAgain(w.db, by(reviewer), reviewer.session, "key-P1", digest("x")),
    ),
  ).toBe("idempotency_key_reused");
});

test("a claim needs an enrolled agent with the reviewer role", () => {
  const { w, planner } = world();
  const builder2 = w.who("BLD2", "builder", "claude", 5);
  draft(w, "RA", planner);
  expect(
    refusal(() => workPlanReviewClaim(w.db, "RA", rev(w, "RA"), by(builder2), ask("X1", builder2))),
  ).toBe("forbidden");
});

test("an expired lease expires the review and the draft waits again; renew is for the holder", () => {
  const { w, planner, reviewer } = world();
  const other = w.who("REV3", "reviewer", "claude", 4);
  draft(w, "RA", planner);
  const fence = rev(w, "RA");
  workPlanReviewClaim(w.db, "RA", fence, by(reviewer), ask("P1", reviewer));
  const first = workPlanReview(w.db, "P1")?.lease_until ?? 0;

  // Another reviewer cannot renew it.
  let now = first - PLAN_REVIEW_LEASE_MS + 1000;
  w.db.clock = () => now;
  expect(refusal(() => workPlanReviewRenew(w.db, "P1", fence, by(other), other.session))).toBe(
    "run_gone",
  );
  expect(workPlanReview(w.db, "P1")?.lease_until).toBe(first);
  // At the wrong fence not even the holder can.
  expect(
    refusal(() => workPlanReviewRenew(w.db, "P1", fence + 1, by(reviewer), reviewer.session)),
  ).toBe("run_gone");
  // The holder extends it.
  const until = workPlanReviewRenew(w.db, "P1", fence, by(reviewer), reviewer.session);
  expect(until).toBe(now + PLAN_REVIEW_LEASE_MS);
  expect(workPlanReview(w.db, "P1")?.lease_until).toBe(until);
  expect(workPlanReviewOverdue(w.db, now)).toEqual([]);
  expect(workPlanReviewExpire(w.db, "P1")).toBe(false);
  expect(ids(w)).toEqual([]);

  // After the lease it is overdue; expiring it leaves the Request as it was, and listed again.
  now = until + 1;
  expect(workPlanReviewOverdue(w.db, now).map((r) => r.id)).toEqual(["P1"]);
  expect(workPlanReviewExpire(w.db, "P1")).toBe(true);
  expect(workPlanReview(w.db, "P1")).toMatchObject({ state: "expired", ended_at: now });
  expect(workPlanReviewExpire(w.db, "P1")).toBe(false);
  expect(ids(w)).toEqual(["RA"]);
  expect(workRequest(w.db, "RA")?.rev).toBe(fence);
  // The late holder cannot renew; another reviewer takes the draft.
  expect(
    refusal(() => workPlanReviewRenew(w.db, "P1", fence, by(reviewer), reviewer.session)),
  ).toBe("run_gone");
  const taken = workPlanReviewClaim(w.db, "RA", fence, by(other), ask("P2", other));
  expect(taken?.review).toMatchObject({ id: "P2", round: 1, state: "running" });
});

test("a lapsed lease that was never expired does not keep the draft from a new claim", () => {
  const { w, planner, reviewer } = world();
  const other = w.who("REV3", "reviewer", "claude", 4);
  draft(w, "RA", planner);
  const fence = rev(w, "RA");
  workPlanReviewClaim(w.db, "RA", fence, by(reviewer), ask("P1", reviewer));
  const until = workPlanReview(w.db, "P1")?.lease_until ?? 0;
  w.db.clock = () => until + 1;
  expect(ids(w)).toEqual(["RA"]);
  expect(workPlanReviewClaim(w.db, "RA", fence, by(other), ask("P2", other))?.review.id).toBe("P2");
  expect(workPlanReview(w.db, "P1")?.state).toBe("expired");
});

test("a Request changed after the claim is not reviewed under the old claim", () => {
  const { w, planner, reviewer } = world();
  draft(w, "RA", planner);
  const fence = rev(w, "RA");
  workPlanReviewClaim(w.db, "RA", fence, by(reviewer), ask("P1", reviewer));
  w.sql((c) => c.query("UPDATE work_requests SET rev=rev+1 WHERE id='RA'").run());
  expect(
    refusal(() => workPlanReviewRenew(w.db, "P1", fence, by(reviewer), reviewer.session)),
  ).toBe("run_gone");
});

/** Request `id`'s current revision. */
function rev(w: World, id: string): number {
  const r = workRequest(w.db, id);
  if (r === null) throw new Error(`no request ${id}`);
  return r.rev;
}

const TABLES = ["principals", "work_requests", "work_tickets", "work_shapes", "work_shape_runs"];

test("the plan review table is made on a fresh database and on one at v111 without touching rows", () => {
  const fresh = projectBelow(Number.MAX_SAFE_INTEGER);
  const raw0 = new Database(fresh);
  expect(raw0.query("SELECT count(*) AS n FROM work_plan_reviews").get()).toEqual({ n: 0 });
  raw0.close();
  expect(PROJECT.at(-1)?.[0]).toBeGreaterThanOrEqual(112);

  const path = projectBelow(112, (c) => {
    c.run(`
      INSERT INTO principals(id,name,kind,account_id,role,created_at)
        VALUES('A','alex','human','ACCOUNT','owner',1);
      INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
        VALUES('R','site','Site','shaping','P','RMSG','A',1,1);
      INSERT INTO work_shapes(request_id,status,plan) VALUES('R','draft','[]');
      INSERT INTO work_tickets(id,request_id,n,title,profile,state,rev,thread_id,created_by,created_at,updated_at,criteria_rev,fence)
        VALUES('T1','R',1,'One','web','ready',4,'M1','A',1,1,1,2);`);
  });
  const dump = (db: Database) => TABLES.map((t) => db.query(`SELECT * FROM ${t} ORDER BY 1`).all());
  const before = new Database(path);
  expect(before.query("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({
    value: "111",
  });
  expect(
    before.query("SELECT name FROM sqlite_master WHERE name='work_plan_reviews'").get(),
  ).toBeNull();
  const kept = dump(before);
  before.close();

  closeProject(openProject(path));
  const raw = new Database(path);
  // Later migrations add columns with defaults (work_tickets.lead_rounds, v115;
  // work_tickets.review_returns, v119, copied from fix_round); rows are kept.
  const withDefaults = kept.map((rows, i) =>
    TABLES[i] === "work_tickets"
      ? rows.map((row) => {
          const r = row as Record<string, unknown>;
          return {
            ...r,
            lead_rounds: 0,
            review_returns: r.fix_round,
            group_reopens: 0,
            review_rounds: 0,
            review_cap_fix: 0,
          };
        })
      : rows,
  );
  expect(dump(raw)).toEqual(withDefaults);
  expect(raw.query("SELECT count(*) AS n FROM work_plan_reviews").get()).toEqual({ n: 0 });
  const v = raw.query("SELECT value FROM meta WHERE key='schema_version'").get() as {
    value: string;
  };
  expect(Number(v.value)).toBe(PROJECT.at(-1)?.[0] ?? 0);
  // One running review per Request; the state is one of the five.
  const row = (id: string, state: string) =>
    raw.run(
      `INSERT INTO work_plan_reviews(id,request_id,spec_rev,round,state,agent_id,device_id,family,
         lease_until,fence,claim_key,claim_digest,created_at)
       VALUES (?1,'R',1,1,?2,'A','D','claude',9,1,?1,x'00',1)`,
      [id, state],
    );
  row("P1", "running");
  expect(() => row("P2", "running")).toThrow();
  expect(() => row("P3", "paused")).toThrow();
  row("P4", "expired");
  raw.close();
});
