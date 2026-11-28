/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A request's results without a display (crates/hitmeup-desktop
// tests/results.rs, the Interactions board): a question an answer names offers
// Results; a page at a time, each its own generation; a failed page said; the
// card belongs to its chat and keeps no text beyond what the chat and the
// server show now.

import { expect, test } from "bun:test";
import { open } from "../src/ui/desk-newdm.ts";
import { resultsCard, resultsHeading, resultsView } from "../src/ui/desk-results.ts";
import { dm, group, msg, openOps, page, type Rig, rig } from "./support.ts";

/** #ops open: alex asks (m1), bob answers it (m2), carol says hi (m3). */
function ops(): Rig {
  const r = rig([group("G", "ops"), dm("D", "bob")]);
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(
    load,
    page([
      msg("m1", 1, ["alex", "human"], "Is your area ready for 2.4?"),
      msg("m2", 2, ["bob", "human"], "yes", {
        reply_to: "m1",
        answer: { collection: "C1", late: false },
      }),
      msg("m3", 3, ["carol", "human"], "hi"),
    ]),
  );
  r.sync();
  openOps(r);
  r.asked();
  return r;
}

/** The one Results asked: (key, after, generation). */
function askedResults(r: Rig): [string, string | undefined, number] {
  const a = r.asked();
  const c = a[0];
  if (a.length !== 1 || c?.c !== "results") throw new Error(JSON.stringify(a));
  return [c.key, c.after, c.generation];
}

const results = (r: Rig, generation: number, value: unknown) =>
  r.event({ e: "results", generation, result: { ok: true, value } });
const failed = (r: Rig, generation: number, why: string) =>
  r.event({ e: "results", generation, result: { ok: false, why } });

test("results are read a page at a time", () => {
  const r = ops();
  // carol's message is no question.
  r.click("msg-menu-m3");
  expect(r.find("menu-results")).toBeNull();
  r.click("msg-menu-m3");
  r.click("msg-menu-m1");
  r.click("menu-results");
  const [key, after, g] = askedResults(r);
  expect([key, after]).toEqual(["m1", undefined]);
  const p1 = {
    closes_at: "2026-11-17T10:44:00Z",
    closed_at: "2026-11-17T10:44:00Z",
    summary: { answered: 1, no_answer: 1, unseen: 0, not_delivered: 0 },
    respondents: [
      {
        principal: { name: "bob" },
        outcome: "answered",
        answer: { id: "m2", body: "yes", at: "2026-11-17T10:31:00Z" },
      },
    ],
    next: "id-bob",
  };
  // An answer to another read never counts.
  results(r, g + 1, p1);
  expect(resultsCard(r.desk)).toBeUndefined();
  results(r, g, p1);
  expect(r.find("msg-results")).not.toBeNull();
  expect(resultsCard(r.desk)?.rows).toEqual(['bob — answered 10:31: "yes"']);
  // The next page: after the last one shown; a failure is said, the rows shown stay.
  r.click("results-more");
  const [, after2, g2] = askedResults(r);
  expect(after2).toBe("id-bob");
  failed(r, g2, "503 busy");
  expect(resultsView(r.desk)?.unread).toBe("503 busy");
  expect(resultsCard(r.desk)?.rows.length).toBe(1);
  r.click("results-more");
  const [, , g3] = askedResults(r);
  results(r, g3, {
    closed_at: "2026-11-17T10:44:00Z",
    respondents: [{ principal: { name: "carol" }, outcome: "no_answer", answer: null }],
    next: null,
  });
  const card = resultsCard(r.desk);
  expect(card?.rows.length).toBe(2);
  expect(card?.footer.endsWith("Showing all 2.")).toBe(true);
  // Another chat: not shown there.
  const bob = r.desk.sidebar()?.direct[0];
  if (bob === undefined) throw new Error("bob");
  open(r.desk, bob);
  expect(resultsView(r.desk)).toBeUndefined();
});

test("a stopped network side is said", () => {
  const r = ops();
  r.stopped = true;
  r.click("msg-menu-m1");
  r.click("menu-results");
  expect(String(resultsView(r.desk)?.unread)).toContain("network side stopped");
});

function openResults(r: Rig): number {
  r.click("msg-menu-m1");
  r.click("menu-results");
  return askedResults(r)[2];
}

const resultPage = (closed: boolean, who: string, next: string | null) => ({
  closes_at: "2026-11-17T10:44:00Z",
  closed_at: closed ? "2026-11-17T10:44:00Z" : null,
  summary: closed ? { answered: 1 } : null,
  respondents: [{ principal: { name: who }, outcome: null, answer: { id: "m2", body: "yes" } }],
  next,
});

test("the card keeps no text beyond what the chat and server show", () => {
  const r = ops();
  const g = openResults(r);
  results(r, g, resultPage(false, "bob", null));
  expect(String(resultsHeading(r.desk))).toContain("Is your area ready");
  // The chat loaded again: read again from the first page; what was shown goes; the old read never counts.
  r.event({ e: "chat_loaded", key: ["P", "group:G"] });
  const [, after, g2] = askedResults(r);
  expect(after).toBeUndefined();
  expect(resultsCard(r.desk)).toBeUndefined();
  results(r, g, resultPage(false, "old", null));
  expect(resultsCard(r.desk)).toBeUndefined();
  results(r, g2, resultPage(false, "bob", null));
  expect(resultsCard(r.desk)).not.toBeUndefined();
  // A reconnect: hidden until the chat is checked again, then read again.
  r.live.newEpoch();
  r.sync();
  expect(resultsView(r.desk)).toBeUndefined();
  r.event({ e: "projects", projects: [["P", "shop"]] });
  expect(askedResults(r)[1]).toBeUndefined();
  // The chat can no longer be read: the card goes.
  r.event({ e: "chat_failed", key: ["P", "group:G"], why: "403", gone: true });
  expect(resultsCard(r.desk)).toBeUndefined();
});

test("a collection closed between pages is read again", () => {
  const r = ops();
  const g = openResults(r);
  results(r, g, resultPage(false, "bob", "id-bob"));
  r.click("results-more");
  const [, after, g2] = askedResults(r);
  expect(after).toBe("id-bob");
  // Page 2 is closed: not mixed with the open page 1; read again from the first page.
  results(r, g2, resultPage(true, "carol", null));
  const [, after3, g3] = askedResults(r);
  expect(after3).toBeUndefined();
  results(r, g3, resultPage(true, "bob", null));
  const card = resultsCard(r.desk);
  expect(card?.summary).not.toBeNull();
  expect(card?.footer.startsWith("Closed")).toBe(true);
  expect(card?.rows.length).toBe(1);
});

/** A page whose one answer, `a9`, is in no transcript here. */
const unloadedAnswer = (next: string | null) => ({
  closes_at: "2026-11-17T10:44:00Z",
  closed_at: null,
  summary: null,
  respondents: [{ principal: { name: "bob" }, outcome: null, answer: { id: "a9", body: "yes" } }],
  next,
});

const changed = (r: Rig, id: string) =>
  r.event({ e: "message_changed", project: "P", message: id });

test("a change of a shown message reads the results again", () => {
  const r = ops();
  const g = openResults(r);
  results(r, g, unloadedAnswer("id-bob"));
  // Another message: the pages stay, nothing is asked.
  changed(r, "zz");
  expect(r.asked()).toEqual([]);
  expect(resultsCard(r.desk)).not.toBeUndefined();
  // The shown answer `a9`, outside the transcript, edited or deleted.
  changed(r, "a9");
  const [, after, g2] = askedResults(r);
  expect(after).toBeUndefined();
  expect(resultsCard(r.desk)).toBeUndefined();
  // While that read is on its way, a message it does not name changes: no second read.
  changed(r, "zz");
  expect(r.asked()).toEqual([]);
  results(r, g, unloadedAnswer(null));
  expect(resultsCard(r.desk)).toBeUndefined();
  results(r, g2, unloadedAnswer("id-bob"));
  expect(resultsCard(r.desk)).not.toBeUndefined();
  // The question itself changed: read again too.
  changed(r, "m1");
  const [, , g4] = askedResults(r);
  results(r, g4, unloadedAnswer("id-bob"));
  // A next page refused for good: the pages read go.
  r.click("results-more");
  const [, , g5] = askedResults(r);
  failed(r, g5, "address.not_found: Nothing is at collection m1.");
  expect(resultsCard(r.desk)).toBeUndefined();
});

/** Page two: carol's answer `a7`. */
const secondPage = () => ({
  closes_at: "2026-11-17T10:44:00Z",
  closed_at: null,
  summary: null,
  respondents: [{ principal: { name: "carol" }, outcome: null, answer: { id: "a7", body: "no" } }],
  next: null,
});

test("a burst of edits keeps the pages and one read", () => {
  const r = ops();
  const g = openResults(r);
  results(r, g, unloadedAnswer("id-bob"));
  r.click("results-more");
  const [, after, g2] = askedResults(r);
  expect(after).toBe("id-bob");
  for (const id of ["x1", "x2", "a7", "x3", "x4"]) changed(r, id);
  expect(r.asked()).toEqual([]);
  expect(resultsCard(r.desk)?.rows.length).toBe(1);
  // Page two names a7, changed since it was asked: the same page again.
  results(r, g2, secondPage());
  const [, after3, g3] = askedResults(r);
  expect(after3).toBe("id-bob");
  expect(resultsCard(r.desk)?.rows.length).toBe(1);
  results(r, g3, secondPage());
  expect(r.asked()).toEqual([]);
  expect(resultsCard(r.desk)?.rows.length).toBe(2);
});

test("a burst of edits to the question reads once more", () => {
  const r = ops();
  const g = openResults(r);
  results(r, g, unloadedAnswer("id-bob"));
  r.click("results-more");
  const [, , g2] = askedResults(r);
  for (let i = 0; i < 5; i++) changed(r, "m1");
  expect(r.asked()).toEqual([]);
  expect(resultsCard(r.desk)).toBeUndefined();
  // Its answer is dropped; the first page is read once.
  results(r, g2, secondPage());
  const [, after, g3] = askedResults(r);
  expect(after).toBeUndefined();
  expect(r.asked()).toEqual([]);
  results(r, g3, unloadedAnswer("id-bob"));
  expect(resultsCard(r.desk)?.rows.length).toBe(1);
});
