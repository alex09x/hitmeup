/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A browser's work stream (hitmeup-server tests/web_work.rs and
// web_work/transport.rs, the stream cases), and the stream cases of
// worker_agents.rs, work_queue/shape_live.rs and work_runs/owner.rs.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { notify } from "../src/hub.ts";
import { getProjectDb } from "../src/projects.ts";
import { post, send, site } from "./board.ts";
import { ACP, agent, agentsPath, at, create, machineOf, named, sessionOf } from "./catalog.ts";
import { events, open, openFeed } from "./feed.ts";
import { allowed, ready, webProfile } from "./runs.ts";
import { ask, coordinator } from "./shape.ts";
import { testServer } from "./support.ts";
import { call, type Json, login, ok, team } from "./team.ts";

test("a lost seat resets the board and hides later work notices", async () => {
  const t = await team();
  const who = t.srv.browserLogin(t.accounts[0] ?? "", "full");
  const next = events(await openFeed(t.srv, who));
  expect(await next(5000)).toContain("event: ready");
  await t.leave("ops", "bob");
  expect(await next(5000)).toContain("event: reset");
  await ok(post(t, t.alex, "/requests", { chat: "#ops", title: "Private work", code: "private" }));
  expect(await next(400)).toBeNull();
  await ok(post(t, t.alex, "/requests", { chat: "#all", title: "Visible work", code: "public" }));
  expect(await next(5000)).toContain("event: work");
  const limited = t.srv.browserLogin(t.accounts[0] ?? "", "recovery");
  expect((await openFeed(t.srv, limited)).ok).toBe(false);
});

test("a cursor replays visible work and an unknown one resets", async () => {
  const t = await team();
  const who = t.srv.browserLogin(t.accounts[0] ?? "", "full");
  const first = await openFeed(t.srv, who);
  expect(first.headers.get("content-type")).toContain("text/event-stream");
  let next = events(first);
  const ready = String(await next(5000));
  expect(ready).toContain("event: ready");
  const id =
    ready
      .split("\n")
      .find((l) => l.startsWith("id: "))
      ?.slice(4) ?? "";
  await ok(post(t, t.alex, "/requests", { chat: "#all", title: "Write the guide", code: "guide" }));
  const changed = String(await next(5000));
  expect(changed).toContain("event: work");
  expect(changed).toContain(t.pid);
  expect(changed).not.toContain("Write the guide");
  next = events(await openFeed(t.srv, who, { "Last-Event-ID": id }));
  let replay = String(await next(5000));
  if (!replay.includes("event: work")) replay += String(await next(5000));
  expect(replay).toContain("event: work");
  next = events(await openFeed(t.srv, who, { "Last-Event-ID": "unknown" }));
  expect(await next(5000)).toContain("event: reset");
});

test("an expired session gets no cursor for a targeted history gap", async () => {
  const t = await team();
  await ok(post(t, t.alex, "/requests", { chat: "#all", title: "Gap", code: "gap" }));
  const next = events(await openFeed(t.srv, t.srv.browserLogin(t.accounts[0] ?? "", "full")));
  expect(await next(5000)).toContain("event: ready");
  write(getProjectDb(t.srv.state.projects, t.pid), (c) =>
    c.run("UPDATE events SET seq=seq+100000"),
  );
  // The test browser login is a 24-hour session.
  t.srv.clock.advance(25 * 3600 * 1000);
  notify(t.srv.state.hub, t.pid);
  const denied = String(await next(5000));
  expect(denied).toContain("event: access");
  expect(denied).not.toContain("id: ");
});

test("a new profile invalidates a board with no work events", async () => {
  const t = await team();
  const next = events(await openFeed(t.srv, t.srv.browserLogin(t.accounts[0] ?? "", "full")));
  expect(await next(5000)).toContain("event: ready");
  for (const [path, body] of [
    [
      "/repos/web",
      {
        url: "/tmp/work.git",
        base: "main",
        author: { name: "Test Owner", email: "owner@example.org" },
      },
    ],
    ["/profiles/web", { repo: "web", checks: [["true"]] }],
  ] as const) {
    await ok(send(t, "PUT", t.alex, path, body));
    const change = String(await next(5000));
    expect(change).toContain("event: work");
    expect(change).toContain(t.pid);
    expect(change).toContain('"objects":[]');
  }
});

test("a full session does not take another session's streams", async () => {
  const t = await team();
  for (let session = 0; session < 2; session++) {
    const who = t.srv.browserLogin(t.accounts[0] ?? "", "full");
    for (let i = 0; i < 4; i++) expect((await openFeed(t.srv, who)).status).toBe(200);
    expect((await openFeed(t.srv, who)).status).toBe(429);
  }
});

test("a catalog change reaches the owner's open stream", async () => {
  const s = testServer();
  const [owner, ownerId] = login(s, "owner");
  const [, foreignId] = login(s, "foreign");
  const m = await machineOf(s, owner, 27);
  const mine = await open(s, ownerId);
  const theirs = await open(s, foreignId);
  const c = await create(s, m, owner, 0, agent("claude-code", ACP, []));
  let f = await mine.frame(5000);
  expect(f?.[0]).toBe("work");
  expect(f?.[1].machines).toEqual([m.id]);
  expect(await theirs.frame(300)).toBeNull();
  // The machine's own changes are told too.
  const machine = await sessionOf(s, m);
  await ok(
    call(s, "POST", "/v1/worker/agents/claude-code/approve", machine, {
      digest: named(c, "claude-code").digest,
    }),
  );
  f = await mine.frame(5000);
  expect([f?.[0], f?.[1].machines]).toEqual(["work", [m.id]]);
  // A refused change tells nobody.
  expect((await call(s, "POST", agentsPath(m), owner, at(0, agent("late", ACP, [])))).status).toBe(
    409,
  );
  expect(await mine.frame(300)).toBeNull();
});

test("an open page sees a plan run start and its activity", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  const s = await open(t.srv, t.accounts[0] ?? "");
  await s.drain(300);
  // The claim moves the Request to Shaping: a change with its object.
  const q = await ok(ask(t, c, "live1", list));
  const moved = await s.frame(5000);
  expect(moved?.[0]).toBe("work");
  const obj = ((moved?.[1].objects as Json[]) ?? [])[0] as Json;
  expect([obj.kind, obj.state]).toEqual(["request", "shaping"]);
  await s.drain(300);
  // What the plan Run's agent does: the page reads again, no object.
  const run = q.run as Json;
  const path = `/shape-runs/${String(run.id)}/activity`;
  const entry = {
    n: 0,
    at: 1_796_000_000_000,
    kind: "command",
    title: "git log",
    state: "done",
    output: "a1 first",
  };
  const sent = await post(t, c, path, {
    fence: run.fence,
    source: "claude_stream",
    entries: [entry],
  });
  expect(sent.status).toBe(204);
  const told = await s.frame(5000);
  expect([told?.[0], told?.[1].objects]).toEqual(["work", []]);
  // The Request shows it with its plan Run; a person or an old fence may not report.
  const r = await ok(call(t.srv, "GET", "/v1/projects/shop/requests/site", t.alex));
  const a = ((r.shape_runs as Json[])[0] as Json).activity as Json;
  expect([a.source, a.total]).toEqual(["claude_stream", 1]);
  expect((a.entries as Json[])[0]).toEqual(entry);
  expect(
    (await post(t, t.alex, path, { fence: run.fence, entries: [] })).status,
  ).toBeGreaterThanOrEqual(400);
  expect((await post(t, c, path, { fence: 0, entries: [entry] })).status).toBeGreaterThanOrEqual(
    400,
  );
});

test("an open page hears that a git author ends a wait", async () => {
  const t = await team();
  allowed(await ready(t));
  const s = await open(t.srv, t.accounts[0] ?? "");
  await s.drain(300);
  // The author ends the owner's "Waits for you" of the repository: the waiting list reads again; no object.
  const body = {
    url: "/srv/git/web.git",
    base: "main",
    author: { name: "Owner One", email: "owner@example.org" },
  };
  await ok(send(t, "PUT", t.alex, "/repos/web/author", body));
  const told = await s.frame(5000);
  expect(told?.[0]).toBe("work");
  expect([told?.[1].projects, told?.[1].objects]).toEqual([[t.pid], []]);
});
