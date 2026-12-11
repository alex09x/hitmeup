/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The replay of a lead Run's end (only by its holder, at its fence, and with
// the Tickets a split made), and a close that names a Ticket of another
// group, which is refused.

import { expect, test } from "bun:test";
import { lead } from "@hitmeup/proto";
import { isKind } from "../src/error.ts";
import { type LeadEnd, workLeadEnd } from "../src/project/lead-decide.ts";
import { workRequest } from "../src/project/work.ts";
import { type LeadWorld, leadWorld } from "./lead-support.ts";

const enc = (s: string) => new TextEncoder().encode(s);

/** A claimed lead Run of T1 and a way to end it with `decision` by key `key`. */
function claimed(l: LeadWorld, decision: unknown) {
  const run = l.open();
  if (run === null) throw new Error("no run");
  const c = l.claim(run);
  const parsed = lead.Decision.parse(decision);
  return (key: string, change: Partial<LeadEnd> = {}, actor = l.boss.agent) =>
    workLeadEnd(
      l.db,
      run.id,
      {
        fence: c.run.fence,
        key,
        digest: enc(key),
        session: l.boss.session,
        decision: parsed,
        failed: null,
        ...change,
      },
      { actor, role: null, now: 0 },
      l.lines(),
    );
}

/** The error `f` is refused with. */
function refused(f: () => unknown): unknown {
  try {
    f();
  } catch (e) {
    return e;
  }
  return null;
}

test("a replay of a split's end returns the Tickets the split made", () => {
  const l = leadWorld();
  const end = claimed(l, {
    kind: "split",
    reason: "Two separate changes.",
    tickets: [
      { title: "The page", text: "", criteria: ["index.html opens"], profile: "web" },
      { title: "The link", text: "", criteria: ["the menu links it"], profile: "web" },
    ],
  });
  const first = end("e1");
  expect(first.created.map((t) => t.n)).toEqual([2, 3]);
  const again = end("e1");
  expect(again.created.map((t) => [t.id, t.n, t.title])).toEqual(
    first.created.map((t) => [t.id, t.n, t.title]),
  );
  expect(again.ticket.state).toBe("superseded");
  expect(workRequest(l.db, "R1")?.next_ticket).toBe(4);
  expect(l.log("lead_split")).toHaveLength(1);
});

test("a replay is the holder's own: another agent, session or fence is refused as gone", () => {
  const l = leadWorld();
  const end = claimed(l, { kind: "close", reason: "Done.", outcome: "cancelled" });
  const first = end("e1");
  const other = l.who("OTHER", "coordinator", "codex", 4);
  expect(
    isKind(
      refused(() => end("e1", {}, other.agent)),
      "run_gone",
    ),
  ).toBe(true);
  expect(
    isKind(
      refused(() => end("e1", { session: other.session })),
      "run_gone",
    ),
  ).toBe(true);
  expect(
    isKind(
      refused(() => end("e1", { fence: first.run.fence + 1 })),
      "run_gone",
    ),
  ).toBe(true);
  // The holder's own replay still answers, and nothing was applied again.
  expect(end("e1").ticket.rev).toBe(first.ticket.rev);
  expect(l.log("lead_close")).toHaveLength(1);
  expect(l.used()).toBe(1);
});

test("a close may not name a replacement of another group", () => {
  const l = leadWorld();
  l.b.group("G9");
  const r = l.b.build(l.b.requestIn("G9", "R9", "other"));
  l.b.ticket("T9", r.id);
  l.b.ticket("T3", "R1", ["T1"]);
  const end = claimed(l, {
    kind: "close",
    reason: "other#1 did it.",
    outcome: "superseded",
    replaced_by: "other#1",
  });
  const e = refused(() => end("e1"));
  expect(isKind(e, "work_rule")).toBe(true);
  expect(e instanceof Error ? e.message : "").toContain("other#1 is not of this Ticket's group.");
  // Nothing changed: T1 still waits for the lead, T3 still waits for T1.
  expect([l.ticket().state, l.ticket().waits, l.used()]).toEqual(["review", "lead", 0]);
  const blocks = l.sql((c) =>
    c
      .query<{ b: string }, []>("SELECT blocked_by AS b FROM work_blocks WHERE ticket_id='T3'")
      .all()
      .map((x) => x.b),
  );
  expect(blocks).toEqual(["T1"]);
});
