/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead's decisions, each applied in the transaction of the lead Run's
// end: the Ticket and Request states that result, and the journal entry with
// the decision's kind and reason. Accept is refused when the Ticket's
// candidate or revision changed after the claim.

import { expect, test } from "bun:test";
import { lead } from "@hitmeup/proto";
import { isKind } from "../src/error.ts";
import { openRoundTx } from "../src/project/lead-core.ts";
import { workLeadEnd } from "../src/project/lead-decide.ts";
import { workLeadPending } from "../src/project/lead-runs.ts";
import { workRequest, workTicketById } from "../src/project/work.ts";
import { workKeepDoneAfterReview } from "../src/project/work-review-cap.ts";
import { workShape, workShapePending } from "../src/project/work-shape.ts";
import { type LeadWorld, leadWorld } from "./lead-support.ts";
import { resubmitWorld } from "./resubmit-support.ts";

const CRITERIA = ["index.html opens", "it names hitmeup"];

test("a critical verdict at the cap asks for one recommendation without applying a lead rewrite", () => {
  const l = leadWorld();
  l.sql((c) => c.run("UPDATE work_tickets SET review_rounds=2 WHERE id='T1'"));
  l.reviewed("not_met");
  const [run] = workLeadPending(l.db);
  if (!run) throw new Error("No lead Run for the capped critical finding");
  expect(run.cause).toBe("review_cap");
  expect(l.ticket()).toMatchObject({ state: "review", waits: "lead", review_rounds: 3 });
  const result = l.end(l.claim(run), {
    kind: "rewrite",
    reason: "A person should approve new criteria.",
    title: "Proposed rewrite",
    text: "Change the scope.",
    profile: "web",
    criteria: CRITERIA,
  });
  expect(result.ticket).toMatchObject({ state: "review", waits: "person", review_rounds: 3 });
  expect(result.ticket.title).not.toBe("Proposed rewrite");
  expect(l.runs()).toHaveLength(1);
  expect(workLeadPending(l.db)).toEqual([]);
  expect(openIntents(l, "T1")).toBe(0);
});

test("a capped group lead Run can be claimed on a Done Ticket and a failure hands it to a person", () => {
  const l = leadWorld();
  l.sql((c) => c.run("UPDATE work_tickets SET state='done', review_rounds=3 WHERE id='T1'"));
  const run = l.sql((c) => openRoundTx(c, l.ticket(), "review_cap", l.b.by(20)));
  if (!run) throw new Error("No lead Run for the capped group review");
  const result = l.end(l.claim(run), null, "The lead stopped.");
  expect(result.ticket).toMatchObject({ state: "done", waits: "person", review_rounds: 3 });
  const rev = result.ticket.rev;
  expect(() =>
    workKeepDoneAfterReview(l.db, "T1", rev, { ...l.b.by(30), actor: l.boss.agent }),
  ).toThrow();
  expect(workKeepDoneAfterReview(l.db, "T1", rev, l.b.by(30))).toMatchObject({
    state: "done",
    waits: null,
    review_rounds: 3,
    rev: rev + 1,
  });
  expect(() => workKeepDoneAfterReview(l.db, "T1", rev, l.b.by(30))).toThrow();
  expect(l.runs()).toHaveLength(1);
  expect(openIntents(l, "T1")).toBe(0);
});

test("a critical verdict at the cap goes straight to a person without an enrolled coordinator", () => {
  const w = resubmitWorld();
  w.sql((c) => c.run("UPDATE work_tickets SET review_rounds=2 WHERE id='T1'"));
  w.built();
  w.reviewed("not_met");
  expect(w.ticket()).toMatchObject({ state: "review", waits: "person", review_rounds: 3 });
  expect(w.ticket().note).toContain("No coordinator is available");
  expect(workLeadPending(w.db)).toEqual([]);
});

/** The work_blocks rows of Ticket `id`: what it waits for. */
const blocksOf = (l: LeadWorld, id: string) =>
  l.sql((c) =>
    c
      .query<{ b: string }, [string]>(
        "SELECT blocked_by AS b FROM work_blocks WHERE ticket_id=?1 ORDER BY b",
      )
      .all(id)
      .map((r) => r.b),
  );

const openIntents = (l: LeadWorld, id: string) =>
  l.sql(
    (c) =>
      c
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM work_dispatch WHERE ticket_id=?1 AND state='open'",
        )
        .get(id)?.n,
  );

/** The one journal entry of op `op` on T1: its states and reason. */
function entry(l: LeadWorld, op: string, id = "T1") {
  const all = l.log(op, id);
  expect(all).toHaveLength(1);
  const [e] = all;
  return [e?.actor_id, e?.from_state, e?.to_state, e?.note];
}

test("c2 rewrite: new title, text, criteria and profile; Ready for a fresh build with the counts reset", () => {
  const l = leadWorld();
  l.sql((c) =>
    c.run(
      "UPDATE work_tickets SET fix_round=2, review_rounds=2, failed_reviews=3, escalated=1, fix_source_id=candidate_id WHERE id='T1'",
    ),
  );
  const before = l.ticket();
  const out = l.round({
    kind: "rewrite",
    reason: "The criteria asked for two pages; one is meant.",
    title: "Write one page",
    text: "Only index.html.",
    criteria: CRITERIA,
    profile: "web",
  });
  const t = out.ticket;
  expect([t.state, t.purpose, t.waits, t.title, t.text, t.profile]).toEqual([
    "ready",
    "build",
    null,
    "Write one page",
    "Only index.html.",
    "web",
  ]);
  expect(JSON.parse(t.criteria)).toEqual([
    { id: "c1", text: "index.html opens" },
    { id: "c2", text: "it names hitmeup" },
  ]);
  expect(t.criteria_rev).toBe(before.criteria_rev + 1);
  expect(t.review_rounds).toBe(2);
  expect([t.fix_source_id, t.candidate_id, t.fix_round, t.failed_reviews, t.escalated]).toEqual([
    null,
    null,
    0,
    0,
    false,
  ]);
  expect(openIntents(l, "T1")).toBe(1);
  expect(workRequest(l.db, "R1")?.state).toBe("building");
  expect(entry(l, "lead_rewrite")).toEqual([
    "LEAD",
    "review",
    "ready",
    "The criteria asked for two pages; one is meant.",
  ]);
  expect(out.run.state).toBe("done");
  expect(l.used()).toBe(1);
});

test("c2 split: new Tickets in the Request with their waits, the original superseded, dependents re-pointed", () => {
  const l = leadWorld();
  l.b.ticket("T2", "R1", ["T1"]);
  const out = l.round({
    kind: "split",
    reason: "Two separate changes.",
    tickets: [
      { title: "The page", text: "", criteria: ["index.html opens"], profile: "web" },
      {
        title: "The link",
        text: "",
        criteria: ["the menu links the page"],
        profile: "web",
        blocked_by: [1],
      },
    ],
  });
  const [a, b] = out.created;
  if (a === undefined || b === undefined) throw new Error("no new Tickets");
  expect([a.n, a.state, a.title, b.n, b.state]).toEqual([3, "ready", "The page", 4, "backlog"]);
  expect(JSON.parse(b.criteria)).toEqual([{ id: "c1", text: "the menu links the page" }]);
  expect(blocksOf(l, b.id)).toEqual([a.id]);
  expect(openIntents(l, a.id)).toBe(1);
  expect(out.ticket.state).toBe("superseded");
  expect(out.ticket.note).toBe("Split by the lead into R-1#3, R-1#4: Two separate changes.");
  // T2 waited for T1: it waits for both new Tickets now, still in Backlog.
  expect(blocksOf(l, "T2")).toEqual([a.id, b.id].sort());
  expect(workTicketById(l.db, "T2")?.state).toBe("backlog");
  expect(workRequest(l.db, "R1")).toMatchObject({ state: "building", next_ticket: 5 });
  expect(entry(l, "lead_split")).toEqual(["LEAD", "review", "superseded", "Two separate changes."]);
  expect(l.log("planned", a.id).map((e) => e.note)).toEqual(["Split from R-1#1."]);
});

test("c2 replan: the Request goes back to Shaping with the reason as feedback; the Ticket is superseded, others keep their state", () => {
  const l = leadWorld();
  l.b.ticket("T2", "R1");
  const t2 = workTicketById(l.db, "T2")?.state ?? "missing";
  const reason = "The spec mixes two products; shape it again.";
  const out = l.round({ kind: "replan", reason });
  expect(out.ticket.state).toBe("superseded");
  expect(workTicketById(l.db, "T2")?.state).toBe(t2);
  expect(workRequest(l.db, "R1")?.state).toBe("shaping");
  expect(workShape(l.db, "R1")).toMatchObject({ status: "ready", feedback: reason });
  expect(workShapePending(l.db).map((r) => r.id)).toContain("R1");
  expect(entry(l, "lead_replan")).toEqual(["LEAD", "review", "superseded", reason]);
  expect(entry(l, "lead_replan", "R1")).toEqual(["LEAD", "building", "shaping", reason]);
});

test("c2 close as cancelled: the Ticket is cancelled with the reason", () => {
  const l = leadWorld();
  const out = l.round({ kind: "close", reason: "Not needed any more.", outcome: "cancelled" });
  expect([out.ticket.state, out.ticket.waits]).toEqual(["cancelled", null]);
  expect(out.ticket.note).toBe("Cancelled by the lead: Not needed any more.");
  expect(workRequest(l.db, "R1")?.state).toBe("building");
  expect(entry(l, "lead_close")).toEqual(["LEAD", "review", "cancelled", "Not needed any more."]);
});

test("c2 close as superseded: the Ticket names its replacement, and what waited for it waits for that one", () => {
  const l = leadWorld();
  l.b.ticket("T2", "R1");
  l.b.ticket("T3", "R1", ["T1"]);
  const reason = "R-1#2 already put the page in main.";
  const out = l.round({ kind: "close", reason, outcome: "superseded", replaced_by: "R-1#2" });
  expect(out.ticket.state).toBe("superseded");
  expect(out.ticket.note).toBe(`Superseded by R-1#2 (the lead): ${reason}`);
  expect(blocksOf(l, "T3")).toEqual(["T2"]);
  expect(workRequest(l.db, "R1")?.state).toBe("building");
  expect(entry(l, "lead_close")).toEqual(["LEAD", "review", "superseded", reason]);
  // A replacement that does not exist is refused, and nothing changes.
  const l2 = leadWorld();
  const run = l2.open();
  if (run === null) throw new Error("no run");
  const c = l2.claim(run);
  const bad = { kind: "close", reason, outcome: "superseded", replaced_by: "R-1#9" };
  expect(() => l2.end(c, bad)).toThrow("There is no Ticket R-1#9.");
  expect([l2.ticket().state, l2.ticket().waits, l2.used()]).toEqual(["review", "lead", 0]);
});

test("c2 accept: the current candidate is accepted with the lead's explanation", () => {
  const l = leadWorld();
  const reason = "c1 was cannot_check: I ran bun test in a copy; 12 pass.";
  const out = l.round({ kind: "accept", reason, candidate: l.candidate.id });
  expect([out.ticket.state, out.ticket.waits, out.ticket.accepted_candidate_id]).toEqual([
    "accepted",
    null,
    l.candidate.id,
  ]);
  expect(out.ticket.note).toBe(reason);
  expect(workRequest(l.db, "R1")?.state).toBe("building");
  expect(entry(l, "lead_accept")).toEqual(["LEAD", "review", "accepted", reason]);
});

test("c2 ask: the Ticket waits for a person with the question", () => {
  const l = leadWorld();
  const reason = "Both readings fit.";
  const out = l.round({
    kind: "ask",
    reason,
    question: "Which page?",
    options: ["root", "public", "both"],
    recommended: 3,
  });
  expect([out.ticket.state, out.ticket.waits, out.ticket.note]).toEqual([
    "review",
    "person",
    "The lead asks: Which page?",
  ]);
  expect(workRequest(l.db, "R1")?.state).toBe("building");
  expect(entry(l, "lead_ask")).toEqual(["LEAD", "review", "review", reason]);
});

/** End `c` with an accept of the candidate the lead saw; the error it is refused with. */
function refusedAccept(l: LeadWorld, c: ReturnType<LeadWorld["claim"]>): unknown {
  try {
    l.end(c, { kind: "accept", reason: "Checked.", candidate: c.run.candidate_id ?? "" });
  } catch (e) {
    return e;
  }
  return null;
}

test("c3: accept is refused as gone when the Ticket's candidate changed after the claim", () => {
  const l = leadWorld();
  const run = l.open();
  if (run === null) throw new Error("no run");
  const c = l.claim(run);
  // Another build became the candidate; the Ticket's revision is the same.
  l.sql((db) => {
    db.run("CREATE TEMP TABLE copy AS SELECT * FROM work_runs WHERE id='RUN1'");
    db.run("UPDATE copy SET id='RUN9', fence=fence+100, claim_key='claim-RUN9'");
    db.run("INSERT INTO work_runs SELECT * FROM copy");
    db.run("UPDATE work_tickets SET candidate_id='RUN9' WHERE id='T1'");
  });
  expect(l.ticket().rev).toBe(c.run.fence);
  expect(isKind(refusedAccept(l, c), "run_gone")).toBe(true);
  expect([l.ticket().state, l.ticket().accepted_candidate_id, l.used()]).toEqual([
    "review",
    null,
    0,
  ]);
});

test("c3: accept is refused as gone when the Ticket's revision changed after the claim", () => {
  const l = leadWorld();
  const run = l.open();
  if (run === null) throw new Error("no run");
  const c = l.claim(run);
  l.sql((db) => db.run("UPDATE work_tickets SET rev=rev+1 WHERE id='T1'"));
  expect(isKind(refusedAccept(l, c), "run_gone")).toBe(true);
  expect(l.ticket().state).toBe("review");
  // An accept that names another candidate than the current one is refused too.
  const l2 = leadWorld();
  const run2 = l2.open();
  if (run2 === null) throw new Error("no run");
  const c2 = l2.claim(run2);
  let e: unknown;
  try {
    l2.end(c2, { kind: "accept", reason: "Checked.", candidate: "RUN7" });
  } catch (x) {
    e = x;
  }
  expect(isKind(e, "run_gone")).toBe(true);
});

test("an end is replayed by its key; another end of an ended Run is gone", () => {
  const l = leadWorld();
  const run = l.open();
  if (run === null) throw new Error("no run");
  const c = l.claim(run);
  const enc = (s: string) => new TextEncoder().encode(s);
  const by = { actor: l.boss.agent, role: null, now: 0 };
  const decision = lead.Decision.parse({ kind: "close", reason: "Done.", outcome: "cancelled" });
  const end = (key: string) =>
    workLeadEnd(
      l.db,
      run.id,
      {
        fence: c.run.fence,
        key,
        digest: enc(key),
        session: l.boss.session,
        decision,
        failed: null,
      },
      by,
      l.lines(),
    );
  const first = end("e1");
  const again = end("e1");
  expect([again.run.state, again.ticket.state, again.ticket.rev]).toEqual([
    "done",
    "cancelled",
    first.ticket.rev,
  ]);
  expect(l.used()).toBe(1);
  expect(l.log("lead_close")).toHaveLength(1);
  let e: unknown;
  try {
    end("e2");
  } catch (x) {
    e = x;
  }
  expect(isKind(e, "run_gone")).toBe(true);
});

test("a Ticket that stopped waiting for the lead makes the Run gone", () => {
  const l = leadWorld();
  const run = l.open();
  if (run === null) throw new Error("no run");
  const c = l.claim(run);
  l.sql((db) => db.run("UPDATE work_tickets SET waits=NULL WHERE id='T1'"));
  let e: unknown;
  try {
    l.end(c, { kind: "replan", reason: "Again." });
  } catch (x) {
    e = x;
  }
  expect(isKind(e, "run_gone")).toBe(true);
  expect(workRequest(l.db, "R1")?.state).toBe("building");
});
