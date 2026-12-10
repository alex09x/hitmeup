/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The poll interval gate: a repository is read no more often than its own
// project's effective interval, and a changed interval applies at the next
// refresh, with no restart.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import { due, type IssueRepo, pollIssues } from "../src/worker-issues.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";

let fake: FakeGithub;
let dir: string;
let config: string;
let env: (n: string) => string | undefined;

beforeAll(() => {
  fake = startFakeGithub();
  dir = mkdtempSync(join(tmpdir(), "worker-issues-interval-"));
  const gh = fakeGh(dir, "tok");
  env = (n) => ({ HMU_GITHUB_API: fake.apiBase, HMU_GH: gh })[n];
});
afterAll(() => {
  fake.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  config = join(dir, `cfg-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(config, "worker"), { recursive: true, mode: 0o700 });
  chmodSync(join(config, "worker"), 0o700);
  fake.issues.length = 0;
});

function server() {
  const sent: number[] = [];
  const projects: string[] = [];
  const client = {
    call: async (_m: string, p: string, o: { body: { issues: { number: number }[] } }) => {
      for (const i of o.body.issues) sent.push(i.number);
      projects.push(p.split("/")[4] ?? "");
      return { items: o.body.issues.map((i) => ({ number: i.number })), failed: [] };
    },
  } as unknown as Client;
  return { client, sent, projects };
}

const repo = (project: string, poll_interval_s?: number): IssueRepo => ({
  project,
  project_id: `id-${project}`,
  repo: "web",
  github: `https://github.com/${fake.repo}`,
  ...(poll_interval_s !== undefined ? { poll_interval_s } : {}),
});

const quiet = () => {};

test("due: no interval or no earlier read is due; otherwise the interval must have passed", () => {
  const g = repo("a", 100);
  expect(due(repo("a"), 5_000, 5_001)).toBe(true);
  expect(due(g, undefined, 5_000)).toBe(true);
  expect(due(g, 1_000, 100_999)).toBe(false);
  expect(due(g, 1_000, 101_000)).toBe(true);
});

test("a repository is read again only after its project's interval; the other project's own interval applies", async () => {
  fake.addIssue({ title: "one" });
  const s = server();
  let t = 1_000_000;
  const both = [repo("slow", 7_200), repo("fast", 60)];
  // First pass: both are read (never read before).
  await pollIssues(s.client, config, both, env, quiet, () => t);
  expect(s.projects.sort()).toEqual(["id-fast", "id-slow"]);
  // Two minutes on: only the 60 s project is due; the 2 h project is left alone.
  s.projects.length = 0;
  fake.addIssue({ title: "two" });
  t += 120_000;
  await pollIssues(s.client, config, both, env, quiet, () => t);
  expect(new Set(s.projects)).toEqual(new Set(["id-fast"]));
});

test("a changed interval takes effect at the next refresh without a restart", async () => {
  fake.addIssue({ title: "one" });
  const s = server();
  let t = 5_000_000;
  await pollIssues(s.client, config, [repo("shop", 7_200)], env, quiet, () => t);
  expect(s.sent).toEqual([1]);
  fake.addIssue({ title: "two" });
  t += 600_000;
  // Ten minutes on, a 2 h interval: not read.
  await pollIssues(s.client, config, [repo("shop", 7_200)], env, quiet, () => t);
  expect(s.sent).toEqual([1]);
  // The project now says 5 minutes: the same state file, read at the next refresh.
  await pollIssues(s.client, config, [repo("shop", 300)], env, quiet, () => t);
  expect(s.sent).toEqual([1, 1, 2]);
  // And the new interval holds: just after, nothing more.
  await pollIssues(s.client, config, [repo("shop", 300)], env, quiet, () => t + 1_000);
  expect(s.sent).toEqual([1, 1, 2]);
});

test("a failed hand-in counts as an attempt: no retry before the interval", async () => {
  fake.addIssue({ title: "one" });
  let down = true;
  let calls = 0;
  const client = {
    call: async () => {
      calls += 1;
      if (down) throw new Error("server down");
      return { items: [{ number: 1 }], failed: [] };
    },
  } as unknown as Client;
  const lines: string[] = [];
  const say = (l: string) => lines.push(l);
  let t = 9_000_000;
  const r = [repo("shop", 7_200)];
  await pollIssues(client, config, r, env, say, () => t);
  expect(calls).toBe(1);
  expect(lines.length).toBe(1);
  // A minute on, the interval is 2 h: not read again.
  t += 60_000;
  await pollIssues(client, config, r, env, say, () => t);
  expect(calls).toBe(1);
  // After the interval the issue is read again and handed in.
  down = false;
  t += 7_200_000;
  await pollIssues(client, config, r, env, say, () => t);
  expect(calls).toBe(2);
});
