/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group of an issue's Request in the store: the team group of a
// repository, and the move of a Request handed in again.

import { expect, test } from "bun:test";
import { insertPrincipal } from "../src/project/principals.ts";
import { workRequest } from "../src/project/work.ts";
import { workerTeamGroup, workRequestFromIssue } from "../src/project/work-issues.ts";
import { workSetRepoLink } from "../src/project/work-repo-link.ts";
import { workSetRepo } from "../src/project/work-setup.ts";
import { ALL, lineIn, newBoard } from "./board-support.ts";
import { human, sql } from "./worker-team-support.ts";

const LINK = "https://github.com/alex09x/app";
const AUTHOR = { name: "Test Owner", email: "owner@example.org" };

function fixture(settings: object = {}) {
  const b = newBoard();
  insertPrincipal(b.db, human("O", "acc-O", "owner"));
  workSetRepo(b.db, "app", "/srv/app.git", "main", AUTHOR, "O", 1);
  workSetRepoLink(b.db, "app", { github: LINK, issues_intake: true, ...settings }, "O", 2);
  b.group("DEV");
  b.group("OTHER");
  let n = 0;
  /** Issue 1 by `author` handed in as a new call, with `team` as the repository's team group. */
  const hand = (author: string, team: string | null) => {
    n += 1;
    const [now, line] = b.tick();
    const r = {
      id: `R${n}`,
      code: `issue-${n}`,
      title: "Issue 1",
      text: "Please add a page.",
      chat_id: ALL,
      binding: "app",
      number: 1,
      url: `${LINK}/issues/1`,
      author,
    };
    return workRequestFromIssue(b.db, r, b.by(now), lineIn(ALL, line, line, now), team);
  };
  /** A worker team of repository `app` in group `group`. */
  const teamIn = (id: string, group: string) =>
    sql(b.db, (c) => {
      c.run("PRAGMA foreign_keys=OFF");
      c.query(
        "INSERT INTO worker_teams(id,owner_account_id,group_id,repo,profile,profile_rev) VALUES (?1,?3,?2,'app','p',1)",
      ).run(id, group, `acc-${id}`);
    });
  const lineChats = (thread: string) =>
    sql(b.db, (c) =>
      c
        .query<{ chat_id: string }, [string]>("SELECT chat_id FROM messages WHERE thread_id=?1")
        .all(thread)
        .map((m) => m.chat_id),
    );
  return { ...b, hand, teamIn, lineChats };
}

test("the team group of a repository: the oldest team, none without one", () => {
  const f = fixture();
  expect(workerTeamGroup(f.db, "app")).toBeNull();
  f.teamIn("T2", "OTHER");
  f.teamIn("T1", "DEV");
  expect(workerTeamGroup(f.db, "app")).toEqual({ id: "DEV", name: "dev" });
  expect(workerTeamGroup(f.db, "other")).toBeNull();
});

test("an issue in Shaping without Tickets handed in again moves to the team's group", () => {
  const f = fixture({ issues_auto: true });
  f.teamIn("T1", "DEV");
  const first = f.hand("alex09x", null);
  expect(first.request).toMatchObject({ state: "shaping", chat_id: ALL });
  const again = f.hand("alex09x", "DEV");
  expect(again.created).toBe(false);
  expect(again.request).toMatchObject({ id: first.request.id, chat_id: "DEV" });
  expect(again.request.rev).toBe(first.request.rev + 1);
  expect(f.lineChats(first.request.thread_id).every((c) => c === "DEV")).toBe(true);
  // Where the team works already, nothing changes.
  expect(f.hand("alex09x", "DEV").request.rev).toBe(again.request.rev);
  expect(workRequest(f.db, first.request.id)?.chat_id).toBe("DEV");
});

test("a group where a team of the repository works keeps the Request", () => {
  const f = fixture({ issues_auto: true });
  f.teamIn("T1", "DEV");
  f.teamIn("T2", "OTHER");
  const first = f.hand("alex09x", null);
  f.teamIn("T3", ALL);
  expect(f.hand("alex09x", "DEV").request).toMatchObject({ id: first.request.id, chat_id: ALL });
});

test("a Request with Tickets, or not in Shaping, keeps its group", () => {
  const inbox = fixture();
  const a = inbox.hand("alex09x", null);
  expect(a.request.state).toBe("inbox");
  expect(inbox.hand("alex09x", "DEV").request).toMatchObject({ chat_id: ALL, rev: a.request.rev });

  const f = fixture({ issues_auto: true });
  const first = f.hand("alex09x", null).request;
  // A Ticket on a Request that is still in Shaping: only the Ticket stops the move.
  f.ticket("T1", first.id);
  const held = workRequest(f.db, first.id);
  expect(held?.state).toBe("shaping");
  expect(f.hand("alex09x", "DEV").request).toMatchObject({ chat_id: ALL, rev: held?.rev });

  const g = fixture({ issues_auto: true });
  const second = g.hand("alex09x", null).request;
  g.build(second);
  expect(g.hand("alex09x", "DEV").request).toMatchObject({ chat_id: ALL, state: "building" });
});

test("a pending external Request moves and stays pending", () => {
  const f = fixture();
  const first = f.hand("mallory", null).request;
  expect(first.approval).toBe("pending");
  const again = f.hand("mallory", "DEV");
  expect(again.created).toBe(false);
  expect(again.request).toMatchObject({ id: first.id, chat_id: "DEV", approval: "pending" });
  expect(again.request.text).toBe(first.text);
});
