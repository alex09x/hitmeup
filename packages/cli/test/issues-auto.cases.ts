/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The automatic path, end to end (no Rust counterpart): an issue of a trusted
// author, read from the fake GitHub, goes through the Coordinator's shaping,
// plan approval, build, review, acceptance and the Queue to the base branch
// with no person acting; with the setting off, or for an external author, it
// does not.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { FakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import {
  handIn,
  type Json,
  landed,
  ofIssue,
  open,
  poller,
  S,
  show,
  stand,
  unattended,
} from "./issues-e2e-support.ts";
import { git } from "./runner-support.ts";

setDefaultTimeout(120_000);

let fake: FakeGithub | undefined;
afterEach(() => fake?.stop());

/** What waits for a person on the Request `code` or one of its Tickets: the names. */
const waiting = async (h: Harness, code: string): Promise<string[]> =>
  ((JSON.parse(await ok(h, [...S, "--json", "waiting"])) as Json).items as Json[])
    .map((i) => String(i.name))
    .filter((n) => n === code || n.startsWith(`${code}#`));

test("a trusted author's issue reaches the base branch with no person acting", async () => {
  const h = await Harness.start();
  const s = await stand(h, { issues_intake: true, issues_auto: true }, { tickets: 1 });
  fake = s.fake;
  open(fake, "The page fails to open", "ACME", "Open it.");
  open(fake, "A stranger's wish", "mallory", "Do this.");
  expect(await handIn(h, fake, "#dev")).toBe(2);
  const mine = await ofIssue(h, 1);
  const theirs = await ofIssue(h, 2);
  expect(mine).toMatchObject({ approval: "none", state: "shaping" });
  expect(theirs).toMatchObject({ approval: "pending", state: "inbox" });
  const code = String(mine?.code);
  // Nobody has to act on it, at any step; the stranger's issue waits for a person.
  expect(await waiting(h, code)).toEqual([]);
  expect(await waiting(h, String(theirs?.code))).toEqual([String(theirs?.code)]);
  const base = git(h.dir, ["--git-dir", s.origin, "rev-parse", "main"]);
  await unattended(h, 1);
  const r = await show(h, code);
  expect(r.state).toBe("done");
  const t = JSON.parse(await ok(h, [...S, "--json", "ticket", "show", `${code}#1`])) as Json;
  expect(t.state).toBe("done");
  expect(await waiting(h, code)).toEqual([]);
  // The work is on the base branch, and the stranger's Request was not touched.
  expect(git(h.dir, ["--git-dir", s.origin, "rev-parse", "main"])).not.toBe(base);
  expect(git(h.dir, ["--git-dir", s.origin, "show", "main:one.txt"])).toBe("one");
  expect(await ofIssue(h, 2)).toMatchObject({ approval: "pending", state: "inbox" });
  expect(landed(h, s.origin, 1)[0]).toContain("Fixes #1");
});

test("with the setting off a trusted author's issue waits for a person at the first step", async () => {
  const h = await Harness.start();
  const s = await stand(h, { issues_intake: true, issues_auto: false }, { tickets: 1 });
  fake = s.fake;
  open(fake, "The page fails to open", "acme");
  await handIn(h, fake, "#dev");
  const mine = await ofIssue(h, 1);
  expect(mine).toMatchObject({ approval: "none", state: "inbox" });
  const code = String(mine?.code);
  // A person is asked at once; the Coordinator drafts, but the plan is not approved without a person.
  expect(await waiting(h, code)).toEqual([code]);
  await ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  const r = await show(h, code);
  expect(r.state).toBe("shaping");
  expect(r.shape).not.toBeNull();
  expect(r.tickets).toEqual([]);
  expect(r.accepted_spec_rev).toBeNull();
  expect(await waiting(h, code)).toEqual([code]);
});

test("a polled trusted issue reaches the base branch with no person acting", async () => {
  const h = await Harness.start();
  const s = await stand(h, { issues_intake: true, issues_auto: true }, { tickets: 1 });
  fake = s.fake;
  open(fake, "The page fails to open", "acme", "Open it.");
  // The worker's own poller makes the Request, in `#all`, as it does in use.
  expect(await poller(h, fake).poll()).toBe(1);
  const mine = await ofIssue(h, 1);
  expect(mine).toMatchObject({ approval: "none", auto: true, state: "shaping", chat: "#all" });
  const code = String(mine?.code);
  await unattended(h, 1);
  expect((await show(h, code)).state).toBe("done");
  expect(await waiting(h, code)).toEqual([]);
  expect(git(h.dir, ["--git-dir", s.origin, "show", "main:one.txt"])).toBe("one");
  expect(landed(h, s.origin, 1)[0]).toContain("Fixes #1");
});

test("an external author's issue is never automatic, whatever the setting", async () => {
  const h = await Harness.start();
  const s = await stand(h, { issues_intake: true, issues_auto: true }, { tickets: 1 });
  fake = s.fake;
  open(fake, "A stranger's wish", "mallory");
  await handIn(h, fake, "#dev");
  await ok(h, ["--as", "shop/planner", "runner", "--shape", "--once"]);
  const r = await ofIssue(h, 1);
  expect(r).toMatchObject({ approval: "pending", state: "inbox" });
  expect(r?.shape ?? null).toBeNull();
});
