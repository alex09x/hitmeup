/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The words of a Request that waits for approval reach no agent (no Rust
// counterpart): Coordinator pick-up skips it, and every agent-facing read
// (the Request, its list, the board, the thread, the claim) withholds its
// title and text until a person approves. A person reads it all along.

import { expect, test } from "bun:test";
import { BASE, get, post, send, thread } from "./board.ts";
import { allowed, webProfile } from "./runs.ts";
import { ask, coordinator } from "./shape.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const MARK = "zxq-marker-4711";

const issue = (n: number, author: string): Json => ({
  chat: "#ops",
  number: n,
  title: `Broken page ${MARK}`,
  text: `The page fails: ${MARK}.`,
  url: `https://github.com/acme/shop/issues/${n}`,
  author,
});

/** A project with repository `web` linked to GitHub, issue intake on, and a Coordinator `planner`. */
async function setup() {
  const t = await team();
  const profile = await webProfile(t);
  await ok(
    send(t, "PUT", t.alex, "/repos/web/link", {
      github: "https://github.com/Acme/Shop",
      issues_intake: true,
    }),
  );
  return { t, c: await coordinator(t, "planner", 1), list: allowed(profile) };
}

const intake = (t: Team, n: number, author: string) =>
  ok(send(t, "POST", t.alex, "/repos/web/issues", issue(n, author)));

/** Every agent-facing read of Request `r` and its thread, as raw text, as `who` reads it. */
async function reads(t: Team, who: string, r: Json): Promise<string[]> {
  // The thread read as it is, with its summary (the board title of the thread).
  const paths = [
    `/requests/${r.code}`,
    "/requests",
    "/board",
    "/waiting",
    `/threads/${r.thread_id}`,
  ];
  const out = await Promise.all(
    paths.map(async (p) => (await call(t.srv, "GET", `${BASE}${p}`, who)).text()),
  );
  out.push(...(await thread(t, who, r.thread_id)));
  return out;
}

test("a pending Request is not picked up and its words reach no agent until approved", async () => {
  const { t, c, list } = await setup();
  const r = await intake(t, 1, "mallory");
  expect(r).toMatchObject({ approval: "pending", state: "inbox" });

  // Shaping does not take it, however often the Coordinator asks.
  expect((await ok(ask(t, c, "k1", list))).run).toBeNull();
  expect((await ok(ask(t, c, "k2", list))).run).toBeNull();

  // The agent's reads: the mark in place of the title, no text, the marker nowhere.
  const seen = await reads(t, c, r);
  for (const text of seen) expect(text).not.toContain(MARK);
  const shown = await get(t, c, `/requests/${r.code}`);
  expect(shown).toMatchObject({
    title: "External author, waits for approval",
    text: "",
    approval: "pending",
    hold: "external author, waits for approval",
  });
  const listed = ((await get(t, c, "/requests")).items as Json[]).find((x) => x.id === r.id);
  expect(listed).toMatchObject({ title: shown.title, text: "" });
  const board = ((await get(t, c, "/board")).requests as Json[]).find((x) => x.id === r.id);
  expect(board).toMatchObject({ title: shown.title, text: "" });

  // A person reads it in full, with the mark.
  for (const who of [t.alex, t.bob]) {
    const full = await get(t, who, `/requests/${r.code}`);
    expect(full).toMatchObject({
      title: `Broken page ${MARK}`,
      text: `The page fails: ${MARK}.`,
      approval: "pending",
      hold: "external author, waits for approval",
    });
  }
  const waiting = ((await get(t, t.alex, "/waiting")).items as Json[]).filter(
    (w) => w.name === r.code,
  );
  expect(waiting).toHaveLength(1);
  expect(waiting[0]).toMatchObject({ title: `Broken page ${MARK}` });
  expect(String(waiting[0]?.why)).toContain("approval");
  // The thread's board title: the person reads the title, the agent the mark.
  const summary = async (who: string) =>
    ((await get(t, who, `/threads/${r.thread_id}`)).thread_summary as Json).work;
  expect(await summary(t.alex)).toMatchObject({ title: `Broken page ${MARK}` });
  expect(await summary(c)).toMatchObject({ title: "External author, waits for approval" });

  // Approve: the Coordinator takes it, and sees what the author wrote.
  await ok(post(t, t.alex, `/requests/${r.code}/approve`, { if_rev: r.rev }));
  const claimed = await ok(ask(t, c, "k3", list));
  expect(claimed.request).toMatchObject({
    code: r.code,
    title: `Broken page ${MARK}`,
    text: `The page fails: ${MARK}.`,
  });
  expect(await get(t, c, `/requests/${r.code}`)).toMatchObject({
    title: `Broken page ${MARK}`,
    text: `The page fails: ${MARK}.`,
    approval: "approved",
    hold: null,
  });
});

test("a trusted author's Request is taken by shaping as before", async () => {
  const { t, c, list } = await setup();
  const r = await intake(t, 2, "ACME");
  expect(r).toMatchObject({ approval: "none", hold: null, title: `Broken page ${MARK}` });
  const claimed = await ok(ask(t, c, "k1", list));
  expect(claimed.request).toMatchObject({ code: r.code, text: `The page fails: ${MARK}.` });
  expect(await get(t, c, `/requests/${r.code}`)).toMatchObject({
    text: `The page fails: ${MARK}.`,
  });
});

test("a pending Request does not hold back an older one that shaping may take", async () => {
  const { t, c, list } = await setup();
  const held = await intake(t, 3, "mallory");
  const open = await intake(t, 4, "acme");
  const claimed = await ok(ask(t, c, "k1", list));
  expect((claimed.request as Json).code).toBe(open.code);
  expect(held.approval).toBe("pending");
  expect(await get(t, t.alex, `/requests/${held.code}`)).toMatchObject({ state: "inbox" });
});

test("a rejected Request keeps its words from agents too", async () => {
  const { t, c, list } = await setup();
  const r = await intake(t, 5, "mallory");
  await ok(post(t, t.alex, `/requests/${r.code}/reject`, { if_rev: r.rev, note: "spam" }));
  expect((await ok(ask(t, c, "k1", list))).run).toBeNull();
  // No person approved it: the agent still reads no words; a person still does.
  for (const text of await reads(t, c, r)) expect(text).not.toContain(MARK);
  expect(await get(t, c, `/requests/${r.code}`)).toMatchObject({
    state: "cancelled",
    approval: "rejected",
    title: "External author, rejected",
    text: "",
    hold: null,
  });
  expect(await get(t, t.alex, `/requests/${r.code}`)).toMatchObject({
    title: `Broken page ${MARK}`,
  });
});
