/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group of an issue's Request: the group of the repository's worker team
// when the call names none, #all without a team, an explicit `chat` wins; a
// Request handed in again in Shaping without Tickets follows the team.

import { expect, test } from "bun:test";
import { BASE, get, send } from "./board.ts";
import { coordinator } from "./shape.ts";
import { call, type Json, ok, team } from "./team.ts";
import { setup, teamMachine } from "./worker.ts";

const ISSUES = "/repos/web/issues";

const issue = (n: number, author: string, extra: Json = {}): Json => ({
  number: n,
  title: `Issue ${n}`,
  text: "It is broken.",
  url: `https://github.com/acme/shop/issues/${n}`,
  author,
  ...extra,
});

/** A project with repository `web` linked to GitHub, issue intake on; no worker team yet. */
async function linked(settings: Json = {}) {
  const t = await team();
  await ok(
    send(t, "PUT", t.alex, "/repos/web", {
      url: "/srv/git/web.git",
      base: "main",
      author: { name: "Test Owner", email: "owner@example.org" },
    }),
  );
  const link = { github: "https://github.com/Acme/Shop", issues_intake: true, ...settings };
  await ok(send(t, "PUT", t.alex, "/repos/web/link", link));
  return t;
}

/** A worker team for repository `web` (its group is #dev). */
async function worked(t: Awaited<ReturnType<typeof team>>) {
  const [id] = await teamMachine(t.srv, t.alex, 61);
  const body = setup(id) as { repo: Json };
  body.repo = {
    name: "web",
    url: "/srv/git/web.git",
    base: "main",
    author: { name: "Test Owner", email: "owner@example.org" },
  };
  await ok(call(t.srv, "PUT", `/v1/projects/${t.name}/worker-team`, t.alex, body));
}

const find = async (t: Awaited<ReturnType<typeof team>>, n: number) =>
  ((await get(t, t.alex, "/requests")).items as Json[]).filter((r) => r.issue_number === n);

test("without `chat` the Request is made in the group of the repository's team", async () => {
  const t = await linked();
  await worked(t);
  const r = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme")));
  expect(r.chat).toBe("#dev");
});

test("without `chat` and without a team the Request is made in #all", async () => {
  const t = await linked();
  const r = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme")));
  expect(r.chat).toBe("#all");
});

test("an explicit `chat` wins over the team's group", async () => {
  const t = await linked();
  await worked(t);
  const r = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme", { chat: "#ops" })));
  expect(r.chat).toBe("#ops");
  const again = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme", { chat: "#ops" })));
  expect(again.chat).toBe("#ops");
});

test("an eligible Request handed in again with an explicit `chat` still moves to the team's group", async () => {
  const t = await linked({ issues_auto: true });
  const first = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme", { chat: "#ops" })));
  expect(first).toMatchObject({ chat: "#ops", state: "shaping" });
  await worked(t);
  const moved = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme", { chat: "#ops" })));
  expect(moved).toMatchObject({ id: first.id, chat: "#dev" });
  expect(await find(t, 1)).toHaveLength(1);
});

test("a Request in #all in Shaping without Tickets moves to the team's group, once", async () => {
  const t = await linked({ issues_auto: true });
  const first = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme")));
  expect(first).toMatchObject({ chat: "#all", state: "shaping" });
  await worked(t);
  const again = await send(t, "POST", t.alex, ISSUES, issue(1, "acme"));
  expect(again.status).toBe(200);
  const moved = await ok(Promise.resolve(again));
  expect(moved).toMatchObject({ id: first.id, chat: "#dev" });
  expect(Number(moved.rev)).toBeGreaterThan(Number(first.rev));
  expect(await find(t, 1)).toHaveLength(1);
  // Handed in a third time: already where the team works.
  const third = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme")));
  expect(third).toMatchObject({ chat: "#dev", rev: moved.rev });
});

test("a Request that is not in Shaping keeps its group", async () => {
  const t = await linked();
  const first = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme")));
  expect(first).toMatchObject({ chat: "#all", state: "inbox", approval: "none" });
  await worked(t);
  const again = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "acme")));
  expect(again).toMatchObject({ id: first.id, chat: "#all", rev: first.rev });
});

test("a pending external Request moves too, and its text stays hidden", async () => {
  const t = await linked();
  const first = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "mallory")));
  expect(first).toMatchObject({ chat: "#all", approval: "pending" });
  await worked(t);
  const moved = await ok(send(t, "POST", t.alex, ISSUES, issue(1, "mallory")));
  expect(moved).toMatchObject({ id: first.id, chat: "#dev", approval: "pending" });
  expect(await find(t, 1)).toHaveLength(1);
  // Still waiting: no agent read shows the text; a person still reads it.
  const c = await coordinator(t, "planner", 1);
  for (const p of [`/requests/${first.code}`, "/requests", "/board", "/waiting"]) {
    const text = await (await call(t.srv, "GET", `${BASE}${p}`, c)).text();
    expect(text).not.toContain("It is broken.");
  }
  const full = await get(t, t.alex, `/requests/${first.code}`);
  expect(full).toMatchObject({ chat: "#dev", approval: "pending", text: "It is broken." });
});
