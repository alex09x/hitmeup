/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Intake of GitHub issues, end to end (no Rust counterpart): the worker's
// poller reads the fake GitHub's issues endpoint and hands them to a real
// server. One issue is one Request however often it is read, pull requests
// and closed issues make none, and switching intake on takes the issues that
// are already open.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { FakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import {
  batches,
  ofIssue,
  open,
  poller,
  requests,
  setGrouping,
  setLink,
  show,
  stand,
} from "./issues-e2e-support.ts";

setDefaultTimeout(120_000);

let fake: FakeGithub | undefined;
afterEach(() => fake?.stop());

async function start(settings: Record<string, unknown>) {
  const h = await Harness.start();
  const s = await stand(h, settings);
  fake = s.fake;
  return { h, fake: s.fake, p: poller(h, s.fake) };
}

test("open issues become Requests with title, text, link, number and author; pull requests and closed issues do not", async () => {
  const { h, fake, p } = await start({ issues_intake: false });
  open(fake, "Page is broken", "bob", "It fails to open.");
  fake.addIssue({ title: "A pull request", pull: true });
  open(fake, "Another", "carol");
  open(fake, "Closed already", "bob");
  fake.closeIssue(4);
  // Intake off: nothing is read, nothing is made.
  expect(await p.poll()).toBe(0);
  expect(await requests(h)).toHaveLength(0);
  // Switched on: all the issues open now are taken.
  await setLink(h, fake, { issues_intake: true });
  expect(await p.poll()).toBe(2);
  const all = await requests(h);
  expect(all).toHaveLength(2);
  const first = await ofIssue(h, 1);
  expect(first).toMatchObject({
    title: "Page is broken",
    issue_number: 1,
    issue_author: "bob",
    issue_url: `https://github.com/${fake.repo}/issues/1`,
  });
  expect(String((await show(h, String(first?.code))).text)).toContain("It fails to open.");
  expect(await ofIssue(h, 2)).toBeUndefined();
  expect(await ofIssue(h, 3)).toMatchObject({ title: "Another", issue_author: "carol" });
  expect(await ofIssue(h, 4)).toBeUndefined();
  expect(all.some((r) => String(r.issue_url).includes("/pull/"))).toBe(false);
});

test("polling again, after a restart, or with the kept ETag lost makes no second Request", async () => {
  const { h, fake, p } = await start({ issues_intake: true });
  open(fake, "One", "bob");
  open(fake, "Two", "bob");
  expect(await p.poll()).toBe(2);
  const before = await requests(h);
  // Nothing changed: GitHub answers 304 and nothing is handed in.
  const notModified = fake.notModified;
  expect(await p.poll()).toBe(0);
  expect(fake.notModified).toBe(notModified + 1);
  // The ETags are lost: all open issues are handed in again, and the server makes no new Request.
  p.forget();
  expect(await p.poll()).toBe(2);
  const after = await requests(h);
  expect(after.map((r) => r.code).sort()).toEqual(before.map((r) => r.code).sort());
  // A new issue makes exactly one more.
  open(fake, "Three", "dave");
  expect(await p.poll()).toBe(3);
  expect(await requests(h)).toHaveLength(3);
  expect(p.said).toEqual([]);
});

test("an issue edited or closed after intake does not change its Request", async () => {
  const { h, fake, p } = await start({ issues_intake: true });
  open(fake, "Original", "bob", "first words");
  await p.poll();
  fake.editIssue(1, { title: "Edited", body: "other words" });
  expect(await p.poll()).toBe(1);
  fake.closeIssue(1);
  await p.poll();
  const rs = await requests(h);
  expect(rs).toHaveLength(1);
  expect(rs[0]?.title).toBe("Original");
  expect(String((await show(h, String(rs[0]?.code))).text)).toContain("first words");
});

test("intake switched off stops the reading, and on again takes the open issues without doubles", async () => {
  const { h, fake, p } = await start({ issues_intake: true });
  open(fake, "One", "bob");
  await p.poll();
  await setLink(h, fake, { issues_intake: false });
  open(fake, "Two", "bob");
  const asked = fake.notModified;
  expect(await p.poll()).toBe(0);
  expect(fake.notModified).toBe(asked);
  expect(await requests(h)).toHaveLength(1);
  await setLink(h, fake, { issues_intake: true });
  expect(await p.poll()).toBe(2);
  expect(await requests(h)).toHaveLength(2);
});

test("one poll is one batch with a Request per issue; handing them in again adds nothing; grouping on keeps them unsorted", async () => {
  const { h, fake, p } = await start({ issues_intake: true });
  open(fake, "One", "acme");
  open(fake, "Two", "acme");
  // Grouping off: ordinary Requests.
  expect(await p.poll()).toBe(2);
  let all = await batches(h);
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({ grouping: false });
  expect((all[0]?.items as { state: string }[]).map((i) => i.state)).toEqual([
    "ordinary",
    "ordinary",
  ]);
  p.forget();
  expect(await p.poll()).toBe(2);
  expect(await batches(h)).toHaveLength(1);
  expect(await requests(h)).toHaveLength(2);
  // Grouping on: the next poll's issues wait unsorted, in a batch of their own.
  await setGrouping(h, true);
  open(fake, "Three", "acme");
  open(fake, "Four", "acme");
  p.forget();
  expect(await p.poll()).toBe(4);
  all = await batches(h);
  expect(all).toHaveLength(2);
  expect(all[1]).toMatchObject({ grouping: true });
  expect(
    (all[1]?.items as { issue_number: number; state: string }[]).map((i) => [
      i.issue_number,
      i.state,
    ]),
  ).toEqual([
    [3, "unsorted"],
    [4, "unsorted"],
  ]);
  expect(await requests(h)).toHaveLength(4);
});
