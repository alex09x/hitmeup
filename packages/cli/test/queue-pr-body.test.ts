/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Github, PullRequest } from "../src/github.ts";
import { pullFor, ticketBranch, withTicket } from "../src/queue-green.ts";
import { PR_LAST_LINE, pullBody } from "../src/queue-pr-body.ts";

const ISSUE = {
  id: "t1",
  name: "gh2119#1",
  title: "Add the thing",
  request_code: "gh2119",
  ticket_n: 1,
  ticket_count: 3,
  text: "Adds the thing to the queue.",
  issue: 2119,
  issue_url: "https://github.com/acme/widgets/issues/2119",
};

interface Opened {
  head: string;
  base: string;
  title: string;
  body: string;
}

function fake(open?: PullRequest) {
  const opened: Opened[] = [];
  const client = {
    findOpenPull: async () => open,
    openPull: async (o: Opened) => {
      opened.push(o);
      return { number: 7, url: "https://x/pull/7", head: o.head, base: o.base, headSha: "a" };
    },
  } as unknown as Github;
  return { client, opened };
}

let state = "";
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "pr-body-"));
});
afterEach(() => rmSync(state, { recursive: true, force: true }));

test("an issue Ticket: branch, bare title, body with the origin", async () => {
  const { client, opened } = fake();
  const branch = ticketBranch(ISSUE.name);
  expect(branch).toBe("hitmeup/gh2119-1");
  await pullFor(client, branch, "main", ISSUE);
  expect(opened).toHaveLength(1);
  expect(opened[0]?.head).toBe("hitmeup/gh2119-1");
  expect(opened[0]?.title).toBe("Add the thing");
  const body = opened[0]?.body ?? "";
  expect(body).toContain("#2119 https://github.com/acme/widgets/issues/2119");
  expect(body).toContain("gh2119");
  expect(body).toContain("gh2119#1");
  expect(body).toContain("Ticket 1 of 3");
  expect(body).toContain("Adds the thing to the queue.");
  expect(body.trimEnd().split("\n").at(-1)).toBe(PR_LAST_LINE);
});

test("a Request not from an issue: branch, bare title, body without issue line", async () => {
  const { issue: _i, issue_url: _u, ...plain } = ISSUE;
  const ticket = { ...plain, request_code: "fix", name: "fix#2", ticket_n: 2 };
  const { client, opened } = fake();
  const branch = ticketBranch(ticket.name);
  await pullFor(client, branch, "main", ticket);
  expect(opened).toHaveLength(1);
  expect(opened[0]?.head).toBe(branch);
  expect(opened[0]?.title).toBe("Add the thing");
  const body = opened[0]?.body ?? "";
  expect(body).toBe(pullBody(ticket));
  expect(body).not.toContain("#2119");
  expect(body.toLowerCase()).not.toContain("issue");
  expect(body).toContain("fix#2");
  expect(body).toContain("Ticket 2 of 3");
  expect(body.endsWith(PR_LAST_LINE)).toBe(true);
});

test("a hand-off without Ticket data still opens a PR", async () => {
  const q = withTicket(state, {
    id: "t9",
    staging_ref: "refs/heads/hmu/queue/t9/1",
  });
  const { client, opened } = fake();
  await pullFor(client, ticketBranch(String(q.name)), "main", q);
  expect(opened[0]?.title).toBe("t9");
  expect(opened[0]?.body).toBe(`Ticket: t9\n\n${PR_LAST_LINE}`);
});

test("the Ticket data survives a resumed hand-off", () => {
  withTicket(state, ISSUE);
  const q = withTicket(state, { id: "t1", staging_ref: "refs/heads/hmu/queue/t1/1" });
  expect(pullBody(q)).toBe(pullBody(ISSUE));
});

test("an open PR of the branch is reused", async () => {
  const open = { number: 3, url: "https://x/pull/3", head: "h", base: "main", headSha: "b" };
  const { client, opened } = fake(open);
  const pr = await pullFor(client, "hitmeup/gh2119-1", "main", ISSUE);
  expect(pr.number).toBe(3);
  expect(opened).toHaveLength(0);
});
