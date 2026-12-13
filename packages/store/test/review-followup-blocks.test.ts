/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A follow-up Ticket written by a review waits for the Ticket the review was
// about: a block in work_blocks until that Ticket lands in main.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { followUpTx } from "../src/project/review-followup.ts";
import { ticketTx, workRequest } from "../src/project/work.ts";
import { releaseDependents } from "../src/project/work-shape.ts";
import { immediate } from "../src/tx.ts";
import { newBoard } from "./board-support.ts";
import { BASE, GREEN, resubmitWorld, sha, type World } from "./resubmit-support.ts";

const verdict = (text: string) =>
  JSON.stringify({
    criteria: [],
    findings: [],
    observations: [{ path: "main.ts", line: 8, text, severity: "minor" }],
  });

/** Ticket `id` is built green and its review accepts it with one remark. */
function acceptWithRemark(w: World, id: string, text: string) {
  const build = w.claim("build", w.builder, null, id);
  w.end(build, w.builder, {
    kind: "result",
    base_sha: BASE,
    head_sha: sha("a"),
    ref_name: `hmu/${id}`,
    facts: GREEN,
    green: true,
    author: { name: "Bob", email: "bob@example.org" },
  });
  const review = w.claim("review", w.reviewer, build.id, id);
  w.end(review, w.reviewer, {
    kind: "review",
    candidate: build.id,
    base_sha: BASE,
    head_sha: sha("a"),
    verdict: verdict(text),
    outcome: "met",
  });
}

/** The Ticket lands: it is Done and its dependents are released. */
const land = (w: World, id: string) =>
  write(w.db, (c) =>
    immediate(c, (tx) => {
      tx.run(`UPDATE work_tickets SET state='done' WHERE id='${id}'`);
      const t = ticketTx(tx, id);
      if (t === null) throw new Error("no ticket");
      releaseDependents(w.db, tx, t, w.b.by(5000), null, 0, "done", null);
    }),
  );

const followups = (w: World) =>
  w.sql((c) =>
    c
      .query<{ id: string; state: string; text: string; rev: number }, []>(
        "SELECT id, state, text, rev FROM work_tickets WHERE title LIKE 'Follow up on%'",
      )
      .all(),
  );

const blocksOf = (w: World, id: string) =>
  w.sql((c) =>
    c
      .query<{ blocked_by: string }, [string]>(
        "SELECT blocked_by FROM work_blocks WHERE ticket_id=?1 ORDER BY blocked_by",
      )
      .all(id)
      .map((x) => x.blocked_by),
  );

const intents = (w: World, id: string) =>
  w.sql(
    (c) =>
      c
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM work_dispatch WHERE ticket_id=?1 AND state='open'",
        )
        .get(id)?.n ?? 0,
  );

function twoTickets() {
  const w = resubmitWorld();
  w.b.ticket("T2", "R1");
  w.sql((c) => c.run("UPDATE work_tickets SET profile='web' WHERE id='T2'"));
  return w;
}

test("c1: a remark on a Ticket that has not landed gives a Backlog follow-up with a block; it is Ready once the source is Done", () => {
  const w = twoTickets();
  acceptWithRemark(w, "T1", "Consider a clearer name");
  expect(w.ticket().state).toBe("accepted");
  const [f] = followups(w);
  expect(f?.state).toBe("backlog");
  expect(blocksOf(w, f?.id ?? "")).toEqual(["T1"]);
  expect(intents(w, f?.id ?? "")).toBe(0);
  land(w, "T1");
  expect(followups(w)[0]?.state).toBe("ready");
  expect(intents(w, f?.id ?? "")).toBe(1);
});

test("each source Ticket has one follow-up with its own block", () => {
  const w = twoTickets();
  acceptWithRemark(w, "T1", "first remark");
  land(w, "T1");
  const [f] = followups(w);
  expect(f?.state).toBe("ready");
  expect(intents(w, f?.id ?? "")).toBe(1);
  acceptWithRemark(w, "T2", "second remark");
  const rows = followups(w);
  expect(rows.length).toBe(2);
  const second = rows.find((x) => x.text.includes("second remark"));
  expect(second?.state).toBe("backlog");
  expect(blocksOf(w, second?.id ?? "")).toEqual(["T2"]);
  expect(intents(w, second?.id ?? "")).toBe(0);
  expect(intents(w, f?.id ?? "")).toBe(1);
  land(w, "T2");
  expect(followups(w).every((row) => row.state === "ready")).toBe(true);
  expect(intents(w, second?.id ?? "")).toBe(1);
});

function direct() {
  const b = newBoard();
  const r = b.spec(b.moved(b.request("R1", "r1"), "shaping"), "Goal: one page.");
  b.ticket("T1", "R1");
  return { b, r };
}

function observe(b: ReturnType<typeof newBoard>, chat: string, key: string, ticket: string) {
  write(b.db, (c) =>
    followUpTx(
      b.db,
      c,
      { key, label: "r1#1", request: "R1", chat, ticket },
      `remark ${key}`,
      "A",
      500,
    ),
  );
}

const rowsOf = (b: ReturnType<typeof newBoard>) =>
  write(b.db, (c) =>
    c
      .query<{ id: string; state: string; blocks: number; intents: number }, []>(
        `SELECT id, state, (SELECT count(*) FROM work_blocks k WHERE k.ticket_id=t.id) AS blocks,
                (SELECT count(*) FROM work_dispatch d WHERE d.ticket_id=t.id AND d.state='open') AS intents
           FROM work_tickets t WHERE title LIKE 'Follow up on%'`,
      )
      .all(),
  );

const setState = (b: ReturnType<typeof newBoard>, id: string, state: string) =>
  write(b.db, (c) => c.query("UPDATE work_tickets SET state=?2 WHERE id=?1").run(id, state));

test("c3: in Shaping the follow-up is Backlog with a block; a Done source gives Ready without one", () => {
  const { b, r } = direct();
  observe(b, r.chat_id, "k1", "T1");
  expect(rowsOf(b).map((x) => [x.state, x.blocks, x.intents])).toEqual([["backlog", 1, 0]]);

  const d = direct();
  setState(d.b, "T1", "done");
  d.b.moved(workRequest(d.b.db, "R1") ?? d.r, "building");
  observe(d.b, d.r.chat_id, "k1", "T1");
  expect(rowsOf(d.b).map((x) => [x.state, x.blocks, x.intents])).toEqual([["ready", 0, 1]]);
});

test("c4: a cancelled or superseded source adds no block, new or appended", () => {
  for (const ended of ["cancelled", "superseded"]) {
    const { b, r } = direct();
    b.ticket("T2", "R1");
    setState(b, "T1", ended);
    observe(b, r.chat_id, "k1", "T1");
    expect(rowsOf(b).map((x) => [x.state, x.blocks])).toEqual([["backlog", 0]]);
    setState(b, "T2", ended);
    observe(b, r.chat_id, "k2", "T2");
    expect(rowsOf(b).map((x) => [x.state, x.blocks])).toEqual([["backlog", 0]]);
  }
});

test("a source that is the follow-up itself does not throw", () => {
  const { b, r } = direct();
  observe(b, r.chat_id, "k1", "T1");
  const [f] = rowsOf(b);
  observe(b, r.chat_id, "k2", f?.id ?? "");
  expect(rowsOf(b).map((x) => x.blocks)).toEqual([1]);
});
