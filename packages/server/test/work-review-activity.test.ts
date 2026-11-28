/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the agent of a live Run does (hitmeup-server
// tests/work_review/activity.rs).

import { expect, test } from "bun:test";
import { get, post } from "./board.ts";
import { open } from "./feed.ts";
import { reviewSetup } from "./review.ts";
import { claim, endBody } from "./runs.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");
const entry = (n: number, kind: string, title: string, state: string) => ({
  n,
  at: 1_796_000_000_000 + n,
  kind,
  title,
  state,
});

async function busy(t: Team): Promise<[string, string, string, unknown, Json]> {
  const [list, builder, rev] = await reviewSetup(t);
  const claimed = await ok(claim(t, builder, "busy", list));
  const run = claimed.run as Json;
  return [`/runs/${String(run.id)}/activity`, builder, rev, run.fence, run];
}

test("a live run reports its activity and the board shows the newest entry", async () => {
  const t = await team();
  const [path, builder, rev, fence, run] = await busy(t);
  const first = {
    fence,
    source: "claude_stream",
    entries: [entry(0, "read", "index.html", "done"), entry(1, "edit", "index.html", "running")],
  };
  expect((await post(t, builder, path, first)).status).toBe(204);
  // A later report of the same entry changes its title and its state, never its kind.
  const update = {
    fence,
    entries: [
      entry(1, "other", "changed title", "done"),
      entry(2, "command", "grep -q '<h1>' index.html", "running"),
    ],
  };
  expect((await post(t, builder, path, update)).status).toBe(204);
  // Only the device that holds the Run; one line, no contents.
  for (const [who, body] of [
    [rev, { fence, entries: [entry(3, "read", "x", "done")] }],
    [builder, { fence, entries: [entry(3, "read", "a\nb", "done")] }],
    [builder, { fence: 0, entries: [entry(3, "read", "x", "done")] }],
  ] as const) {
    const r = await post(t, who, path, body);
    expect(r.status >= 400 && r.status < 500).toBe(true);
  }
  const board = await get(t, t.alex, "/board");
  const card = (((board.requests as Json[])[0] as Json).tickets as Json[])[0] as Json;
  const active = card.active_run as Json;
  expect([(active.now as Json).title, active.activity_source]).toEqual([
    "grep -q '<h1>' index.html",
    "claude_stream",
  ]);
  let tk = await ticket1(t);
  const a = ((tk.runs as Json[])[0] as Json).activity as Json;
  expect([a.source, a.total]).toEqual(["claude_stream", 3]);
  expect((a.entries as Json[])[1]).toEqual(entry(1, "edit", "changed title", "done"));
  // The list stays with the Run after it ends; an ended Run takes no more.
  await ok(post(t, builder, `/runs/${String(run.id)}/end`, endBody(run, "busy-end", 0)));
  const late = await post(t, builder, path, { fence, entries: [entry(3, "read", "x", "done")] });
  expect(late.status >= 400 && late.status < 500).toBe(true);
  tk = await ticket1(t);
  expect((((tk.runs as Json[])[0] as Json).activity as Json).total).toBe(3);
});

test("a live run shows the model its device chose from the start", async () => {
  const t = await team();
  const [path, builder, , fence] = await busy(t);
  const route = {
    tool: "Claude Code",
    model: "claude-sonnet-5-5",
    effort: "medium",
    source: "jev",
    confidence: 0.61,
  };
  expect((await post(t, builder, path, { fence, route })).status).toBe(204);
  // A later route does not replace the first.
  const other = { fence, route: { tool: "Codex", model: "gpt-6-luna", source: "default" } };
  expect((await post(t, builder, path, other)).status).toBe(204);
  const r = ((((await ticket1(t)).runs as Json[])[0] as Json).route ?? {}) as Json;
  expect(r.model).toBe("claude-sonnet-5-5");
  expect(r.summary).toBe(
    "Claude Code claude-sonnet-5-5, effort medium, chosen by Jev (confidence 0.61)",
  );
  // A route that is not one is refused.
  const bad = {
    fence,
    route: { tool: "Claude Code", model: "claude-opus-5-5", effort: "max", source: "jev" },
  };
  const refused = await post(t, builder, path, bad);
  expect(refused.status >= 400 && refused.status < 500).toBe(true);
});

test("a command keeps its masked output and a run keeps at most 400 KB", async () => {
  const t = await team();
  const [path, builder, , fence] = await busy(t);
  // 39 lines of about 100 characters of words: an output that keeps all of itself.
  const body = Array.from({ length: 39 }, (_, i) =>
    `line ${String(i).padStart(2, "0")} ${"word ".repeat(18)}`.trimEnd(),
  ).join("\n");
  const one = (n: number) => ({
    n,
    at: 1_796_000_000_000 + n,
    kind: "command",
    title: `step ${n}`,
    state: "done",
    output: body,
  });
  // In parts under the report's size, as the Runner sends them.
  for (const [from, to] of [
    [0, 40],
    [40, 80],
    [80, 110],
  ] as const) {
    const entries = Array.from({ length: to - from }, (_, i) => one(from + i));
    expect((await post(t, builder, path, { fence, entries })).status).toBe(204);
  }
  const a = (((((await ticket1(t)).runs as Json[])[0] as Json).activity as Json).entries ??
    []) as Json[];
  expect((a[0] as Json).output).toBe("… earlier output dropped");
  expect((a[109] as Json).output).toBe(body);
  const kept = a.reduce((n, e) => n + new TextEncoder().encode(String(e.output)).length, 0);
  expect(kept).toBeLessThanOrEqual(400 * 1024);
  // Output that is not masked is refused.
  const secret = {
    fence,
    entries: [
      {
        n: 110,
        at: 1_796_000_000_200,
        kind: "command",
        title: "env",
        output: "TOKEN=sk-live-abc123def",
      },
    ],
  };
  const r = await post(t, builder, path, secret);
  expect(r.status >= 400 && r.status < 500).toBe(true);
});

test("an open page is told of new activity without a notice", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  // bob follows #ops, the group of the Ticket, in a browser.
  const s = await open(t.srv, t.accounts[0] ?? "");
  const claimed = await ok(claim(t, builder, "busy", list));
  const run = claimed.run as Json;
  // The claim moved the Ticket: that is a change with a notice.
  const moved = await s.frame(5000);
  expect([moved?.[0], (((moved?.[1].objects as Json[]) ?? [])[0] as Json)?.state]).toEqual([
    "work",
    "running",
  ]);
  await s.drain(300);
  // New activity: the page is told to read again, with no object to announce.
  const path = `/runs/${String(run.id)}/activity`;
  const first = {
    n: 0,
    at: 1_796_000_000_000,
    kind: "command",
    title: "mitts test",
    state: "running",
  };
  expect((await post(t, builder, path, { fence: run.fence, entries: [first] })).status).toBe(204);
  const told = await s.frame(5000);
  expect([told?.[0], told?.[1].projects, told?.[1].objects]).toEqual(["work", [t.pid], []]);
  // More output of the same entry is told too, as it comes.
  const more = { ...first, state: "done", output: "test result: ok" };
  expect((await post(t, builder, path, { fence: run.fence, entries: [more] })).status).toBe(204);
  expect((await s.frame(5000))?.[0]).toBe("work");
});
