/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubError, github } from "../src/github.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";

let fake: FakeGithub;
let dir: string;
let gh: string;
const client = () => github({ repo: fake.repo, apiBase: fake.apiBase, gh });

beforeAll(() => {
  fake = startFakeGithub();
  dir = mkdtempSync(join(tmpdir(), "gh-issues-"));
  gh = fakeGh(dir, "tok");
});
afterAll(() => {
  fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("open issues come back, pull requests and closed issues do not", async () => {
  expect(fake.owner).toBe("acme");
  fake.addIssue({ title: "one", body: "first", author: "bob" });
  fake.addIssue({ title: "a pull", pull: true });
  fake.addIssue({ title: "two" });
  fake.addIssue({ title: "gone" });
  fake.closeIssue(4);
  const poll = await client().issues();
  expect(poll.notModified).toBe(false);
  expect(poll.issues).toEqual([
    {
      number: 1,
      title: "one",
      body: "first",
      url: "https://github.com/acme/widgets/issues/1",
      author: "bob",
    },
    {
      number: 3,
      title: "two",
      body: "",
      url: "https://github.com/acme/widgets/issues/3",
      author: "acme",
    },
  ]);
  expect(poll.etag).toBeTruthy();
});

test("a second poll with the stored ETag is not-modified; a change makes a new list", async () => {
  const first = await client().issues();
  const before = fake.notModified;
  const again = await client().issues({ etag: first.etag });
  expect(again.notModified).toBe(true);
  expect(again.issues).toEqual([]);
  expect(fake.notModified).toBe(before + 1);
  fake.addIssue({ title: "three", author: "carol" });
  const next = await client().issues({ etag: first.etag });
  expect(next.notModified).toBe(false);
  expect(next.issues.map((i) => i.number)).toEqual([1, 3, 5]);
  expect(next.etag).not.toBe(first.etag);
});

test("since drops older issues", async () => {
  fake.addIssue({ title: "old", updatedAt: "2020-01-01T00:00:00Z" });
  const poll = await client().issues({ since: "2021-01-01T00:00:00Z" });
  expect(poll.issues.some((i) => i.title === "old")).toBe(false);
});

test("pages are followed", async () => {
  for (let n = 0; n < 120; n++) fake.addIssue({ title: `bulk ${n}` });
  const poll = await client().issues();
  expect(poll.issues.filter((i) => i.title.startsWith("bulk")).length).toBe(120);
});

test("a change on a later page is not hidden by an unchanged first page", async () => {
  const first = await client().issues();
  const again = await client().issues({ etag: first.etag });
  expect(again.notModified).toBe(true);
  const last = first.issues[first.issues.length - 1];
  if (!last) throw new Error("no issues");
  fake.editIssue(last.number, { title: "edited late" });
  const next = await client().issues({ etag: first.etag });
  expect(next.notModified).toBe(false);
  expect(next.issues.map((i) => i.title)).toContain("edited late");
  const settled = await client().issues({ etag: next.etag });
  expect(settled.notModified).toBe(true);
});

test("a rate-limit answer is an error with its status, not retried", async () => {
  fake.rateLimit = true;
  const err = await client()
    .issues()
    .catch((e: unknown) => e);
  fake.rateLimit = false;
  expect(err).toBeInstanceOf(GithubError);
  expect((err as GithubError).status).toBe(403);
  expect((err as GithubError).message).toContain("rate limit");
});
