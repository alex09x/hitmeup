/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A reviewer's follow-up Ticket ("Follow up on X#N") is created Ready, with a
// build intent, when its Request is in Building; written in Shaping it waits
// in Backlog and is readied when the Request goes to Building.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { now } from "../src/project/index.ts";
import { finishTicket } from "../src/project/queue-finish.ts";
import { followUpTx } from "../src/project/review-followup.ts";
import { ticketTx, workRequest, workTicketById } from "../src/project/work.ts";
import { workDispatchSplit } from "../src/project/work-dispatch.ts";
import { publishMinorTx } from "../src/project/work-review-cap.ts";
import { workClaim } from "../src/project/work-runs.ts";
import { releaseDependents } from "../src/project/work-shape.ts";
import { immediate } from "../src/tx.ts";
import { lineIn, newBoard } from "./board-support.ts";
import { BASE, GREEN, resubmitWorld, sha, type World } from "./resubmit-support.ts";

/** A Ticket T1 that passes its review with one observation: its follow-up. */
function acceptedWithObservation(w: World) {
  const build = w.built();
  const run = w.claim("review", w.reviewer, build.id);
  w.end(run, w.reviewer, {
    kind: "review",
    candidate: build.id,
    base_sha: build.base_sha ?? "",
    head_sha: build.head_sha ?? "",
    verdict: JSON.stringify({
      criteria: [],
      findings: [],
      observations: [
        { path: "main.ts", line: 8, text: "Consider a clearer name", severity: "minor" },
      ],
    }),
    outcome: "met",
  });
}

const followup = (w: World) =>
  w.sql((c) =>
    c
      .query<{ id: string; title: string; state: string; rev: number }, []>(
        "SELECT id, title, state, rev FROM work_tickets WHERE id<>'T1'",
      )
      .all(),
  );

test("a running follow-up keeps its revision and new findings share one claimable Ticket", () => {
  const w = resubmitWorld();
  acceptedWithObservation(w);
  land(w, "T1");
  const [first] = followup(w);
  if (!first) throw new Error("No first follow-up");
  claimBuild(w, first.id);
  const running = workTicketById(w.db, first.id);
  const source = w.ticket();
  write(w.db, (c) => {
    const observations = ["One new observation", "Another new observation"];
    publishMinorTx(w.db, c, source, "A", now(w.db), observations);
    publishMinorTx(w.db, c, source, "A", now(w.db), observations);
  });
  expect(workTicketById(w.db, first.id)).toEqual(running);
  const fresh = followup(w).filter((row) => row.id !== first.id);
  expect(fresh).toHaveLength(1);
  const [next] = fresh;
  if (!next) throw new Error("No replacement follow-up");
  expect(next.state).toBe("ready");
  expect(nextBuild(w)).toBe(next.id);
  expect(workTicketById(w.db, next.id)?.text).toBe(
    "Review of R-1#1\n\nOne new observation\n\nReview of R-1#1\n\nAnother new observation",
  );
});

const intents = (w: World, id: string) =>
  w.sql((c) =>
    c
      .query<{ purpose: string; ticket_rev: number }, [string]>(
        "SELECT purpose, ticket_rev FROM work_dispatch WHERE ticket_id=?1 AND state='open'",
      )
      .all(id),
  );

/** The builder's claim reads the first open build intent. */
function nextBuild(w: World): string {
  const first = workDispatchSplit(w.db).workable.find((i) => i.purpose === "build");
  return first?.ticket_id ?? "";
}

/** The builder takes Ticket `id` through the real claim; the Run it made. */
function claimBuild(w: World, id: string) {
  w.sql((c) => {
    c.run(
      "INSERT OR IGNORE INTO work_repos(name,url,base,set_by,set_at) VALUES ('app','/srv/app.git','main','O',1)",
    );
    c.run(
      "INSERT OR IGNORE INTO work_profiles(name,rev,repo,checks,timeout_s,sha256,set_by,set_at) VALUES ('web',1,'app','[]',60,'abc','O',1)",
    );
  });
  const t = workTicketById(w.db, id);
  if (t === null) throw new Error("no ticket");
  const [now, line] = w.b.tick();
  const post = lineIn(t.chat_id, line, t.thread_id, now);
  const runId = `RUN-${id}`;
  const made = workClaim(
    w.db,
    id,
    t.rev,
    {
      run_id: runId,
      key: `claim-${id}`,
      digest: new TextEncoder().encode(id),
      session_id: w.builder.session,
      machine: null,
      provider: null,
      allowed: [
        { repo: "app", url: "/srv/app.git", base: "main", profile: "web", rev: 1, sha256: "abc" },
      ],
      contained: false,
      lease_ms: 60_000,
      body_chars: 4096,
    },
    { actor: w.builder.agent, role: null, now },
    { ...post, msg: { ...post.msg, sender_id: w.builder.agent } },
  );
  if (!("done" in made)) throw new Error("claim replayed");
  return w.run(runId);
}

/** The Queue's landing writes the Ticket's end state: the Ticket is done. */
function land(w: World, id: string) {
  const t = workTicketById(w.db, id);
  if (t === null) throw new Error("no ticket");
  write(w.db, (c) =>
    immediate(c, (tx) => {
      const at = now(w.db);
      finishTicket(tx, t, "done", at);
      const done = ticketTx(tx, id);
      if (done === null) throw new Error("no ticket");
      releaseDependents(w.db, tx, done, w.b.by(at), null, 0, "done", null);
    }),
  );
}

/** Build the Ticket `id` green and pass its review. */
function buildAndAccept(w: World, id: string) {
  const run = claimBuild(w, id);
  w.end(run, w.builder, {
    kind: "result",
    base_sha: BASE,
    head_sha: sha("c"),
    ref_name: "hmu/f",
    facts: GREEN,
    green: true,
    author: { name: "Bob", email: "bob@example.org" },
  });
  const review = w.claim("review", w.reviewer, run.id, id);
  w.end(review, w.reviewer, {
    kind: "review",
    candidate: run.id,
    base_sha: BASE,
    head_sha: sha("c"),
    verdict: JSON.stringify({ criteria: [], findings: [], observations: [] }),
    outcome: "met",
  });
}

test("c1: a follow-up of an accepted Ticket is Ready with an open build intent the builder claims", () => {
  const w = resubmitWorld();
  acceptedWithObservation(w);
  expect(w.ticket().state).toBe("accepted");
  // It waits for T1 to land; then it is Ready.
  expect(followup(w).map((r) => r.state)).toEqual(["backlog"]);
  land(w, "T1");
  const rows = followup(w);
  expect(rows.map((r) => [r.title, r.state])).toEqual([["Follow up on R-1#1", "ready"]]);
  const [f] = rows;
  expect(intents(w, f?.id ?? "")).toEqual([{ purpose: "build", ticket_rev: f?.rev ?? 0 }]);
  // The next Ready Ticket the builder is offered is the follow-up, and it claims it.
  expect(nextBuild(w)).toBe(f?.id ?? "x");
  const run = claimBuild(w, f?.id ?? "");
  expect(run.ticket_id).toBe(f?.id ?? "x");
  expect(run.purpose).toBe("build");
  expect(followup(w)[0]?.state).toBe("running");
});

test("c2: a Request whose only open Ticket is the follow-up stays in Building until it lands", () => {
  const w = resubmitWorld();
  acceptedWithObservation(w);
  // The reviewed Ticket has landed.
  land(w, "T1");
  const f = followup(w)[0];
  expect(f?.state).toBe("ready");
  expect(nextBuild(w)).toBe(f?.id ?? "x");
  const r = workRequest(w.db, "R1");
  expect(r?.state).toBe("building");
  expect(() => w.b.moved(r ?? ({} as never), "done")).toThrow("still open");
  // The follow-up is claimed, built and accepted: still open until it lands.
  buildAndAccept(w, f?.id ?? "");
  expect(followup(w)[0]?.state).toBe("accepted");
  expect(() => w.b.moved(workRequest(w.db, "R1") ?? ({} as never), "done")).toThrow("still open");
  // The Queue lands it: the Request may be done.
  land(w, f?.id ?? "");
  expect(w.b.moved(workRequest(w.db, "R1") ?? ({} as never), "done").state).toBe("done");
});

test("a Backlog Ticket titled like a follow-up is not readied when the Request goes to Building", () => {
  const b = newBoard();
  const r = b.spec(b.moved(b.request("R1", "r1"), "shaping"), "Goal: one page.");
  b.ticket("T9", "R1");
  write(b.db, (c) => {
    c.run("UPDATE work_tickets SET title='Follow up on something', state='backlog' WHERE id='T9'");
  });
  b.moved(workRequest(b.db, "R1") ?? r, "building");
  const row = write(b.db, (c) =>
    c.query<{ state: string }, []>("SELECT state FROM work_tickets WHERE id='T9'").get(),
  );
  expect(row?.state).toBe("backlog");
});

test("d: a follow-up written in Shaping is not started early and is Ready when the Request goes to Building", () => {
  const b = newBoard();
  const r = b.spec(b.moved(b.request("R1", "r1"), "shaping"), "Goal: one page.");
  expect(r.state).toBe("shaping");
  write(b.db, (c) =>
    followUpTx(
      b.db,
      c,
      { key: "k1", label: "r1#1", request: "R1", chat: r.chat_id },
      "a.txt:1 Consider a clearer example.",
      "A",
      500,
    ),
  );
  const open = () =>
    write(b.db, (c) =>
      c
        .query<{ state: string; intents: number }, []>(
          `SELECT state, (SELECT count(*) FROM work_dispatch d WHERE d.ticket_id=t.id AND d.state='open') AS intents
             FROM work_tickets t`,
        )
        .all(),
    );
  expect(open()).toEqual([{ state: "backlog", intents: 0 }]);
  b.moved(workRequest(b.db, "R1") ?? r, "building");
  expect(open()).toEqual([{ state: "ready", intents: 1 }]);
});
