/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The issue poller against the fake GitHub: what it hands to the server, what
// it keeps between polls and restarts, and what it leaves alone.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import { type IssueRepo, pollIssues } from "../src/worker-issues.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";

let fake: FakeGithub;
let dir: string;
let config: string;
let env: (n: string) => string | undefined;

beforeAll(() => {
  fake = startFakeGithub();
  dir = mkdtempSync(join(tmpdir(), "worker-issues-"));
  const gh = fakeGh(dir, "tok");
  env = (n) => ({ HMU_GITHUB_API: fake.apiBase, HMU_GH: gh })[n];
});
afterAll(() => {
  fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

interface Sent {
  path: string;
  body: Record<string, unknown>;
}

/** A server that makes one Request per issue number and answers a batch call, as the real one does. */
function server(failFor: string[] = []) {
  const requests = new Set<string>();
  const sent: Sent[] = [];
  const client = {
    call: async (_m: string, path: string, o: { body: Record<string, unknown> }) => {
      if (failFor.some((p) => path.includes(p))) throw new Error("server said no");
      sent.push({ path, body: o.body });
      const issues = o.body.issues as { number: number }[];
      for (const i of issues) requests.add(`${path}#${i.number}`);
      return { items: issues.map((i) => ({ number: i.number })), failed: [] };
    },
  } as unknown as Client;
  return { client, sent, requests };
}

/** What the server lists: a repository is there only while its intake is on (team or not). */
const grant = (project: string, intake: boolean): IssueRepo[] =>
  intake
    ? [
        {
          project,
          project_id: `id-${project}`,
          repo: "web",
          github: `https://github.com/${fake.repo}`,
        },
      ]
    : [];

beforeEach(() => {
  config = join(dir, `cfg-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(config, "worker"), { recursive: true, mode: 0o700 });
  chmodSync(join(config, "worker"), 0o700);
  fake.issues.length = 0;
});

const quiet = () => {};

test("open issues are handed in with title, text, link, number and author; pull requests are not", async () => {
  fake.addIssue({ title: "one", body: "first", author: "bob" });
  fake.addIssue({ title: "a pull", pull: true });
  const s = server();
  const n = await pollIssues(s.client, config, grant("shop", true), env, quiet);
  expect(n).toBe(1);
  expect(s.sent).toHaveLength(1);
  expect(s.sent[0]?.path).toBe("/v1/worker/projects/id-shop/repos/web/issues/batch");
  expect(s.sent[0]?.body).toEqual({
    issues: [
      {
        number: 1,
        title: "one",
        text: "first",
        url: `https://github.com/${fake.repo}/issues/1`,
        author: "bob",
      },
    ],
  });
});

test("an issue longer than the Request text limit is cut to fit, and the issues after it are handed in", async () => {
  fake.addIssue({ title: "huge", body: "x".repeat(20_000) });
  fake.addIssue({ title: "small", body: "ok" });
  const s = server();
  expect(await pollIssues(s.client, config, grant("shop", true), env, quiet)).toBe(2);
  const issues = s.sent[0]?.body.issues as { title: string; text: string }[];
  expect(s.sent).toHaveLength(1);
  const text = String(issues[0]?.text);
  expect(
    text.endsWith(`\nIssue text was cut. Full issue: https://github.com/${fake.repo}/issues/1`),
  ).toBe(true);
  expect([...`huge\n\n${text}`].length).toBeLessThanOrEqual(16_000);
  expect(issues[1]?.title).toBe("small");
});

test("polling again, or after a restart, hands in nothing when nothing changed", async () => {
  fake.addIssue({ title: "one" });
  const s = server();
  const g = grant("shop", true);
  expect(await pollIssues(s.client, config, g, env, quiet)).toBe(1);
  expect(await pollIssues(s.client, config, g, env, quiet)).toBe(0);
  // A restart is a new call reading the same state file.
  expect(await pollIssues(s.client, config, g, env, quiet)).toBe(0);
  expect(s.requests.size).toBe(1);
  fake.addIssue({ title: "two" });
  // The changed list is handed in again: the server makes no second Request for issue 1.
  await pollIssues(s.client, config, g, env, quiet);
  expect(s.requests.size).toBe(2);
});

test("with intake off nothing is read; turning it on takes the open issues", async () => {
  fake.addIssue({ title: "one" });
  const s = server();
  expect(await pollIssues(s.client, config, grant("shop", false), env, quiet)).toBe(0);
  expect(s.sent).toHaveLength(0);
  const on = grant("shop", true);
  expect(await pollIssues(s.client, config, on, env, quiet)).toBe(1);
  // Off and on again: all that are open then are taken again (the server dedups).
  await pollIssues(s.client, config, grant("shop", false), env, quiet);
  expect(await pollIssues(s.client, config, on, env, quiet)).toBe(1);
  expect(s.requests.size).toBe(1);
});

test("a failure of one project does not stop the others, and is retried", async () => {
  fake.addIssue({ title: "one" });
  const bad = server(["id-bad"]);
  const lines: string[] = [];
  const grants = [...grant("bad", true), ...grant("good", true)];
  const n = await pollIssues(bad.client, config, grants, env, (l) => lines.push(l));
  expect(n).toBe(1);
  expect(bad.sent.map((x) => x.path)).toEqual([
    "/v1/worker/projects/id-good/repos/web/issues/batch",
  ]);
  expect(lines.join("\n")).toContain("bad/web");
  // Not kept as read: the next poll hands the issue to the project that failed.
  const ok = server();
  await pollIssues(ok.client, config, grants, env, quiet);
  expect(ok.sent.map((x) => x.path)).toEqual(["/v1/worker/projects/id-bad/repos/web/issues/batch"]);
});

test("every new issue of one poll goes in one batch call", async () => {
  fake.addIssue({ title: "one" });
  fake.addIssue({ title: "two" });
  fake.addIssue({ title: "three" });
  const s = server();
  expect(await pollIssues(s.client, config, grant("shop", true), env, quiet)).toBe(3);
  expect(s.sent).toHaveLength(1);
  const issues = s.sent[0]?.body.issues as { number: number }[];
  expect(issues.map((i) => i.number)).toEqual([1, 2, 3]);
});

test("an issue the server refuses is reported and the poll is retried", async () => {
  fake.addIssue({ title: "one" });
  const lines: string[] = [];
  const client = {
    call: async () => ({ items: [], failed: [{ number: 1, error: "no text" }] }),
  } as unknown as Client;
  await pollIssues(client, config, grant("shop", true), env, (l) => lines.push(l));
  expect(lines.join("\n")).toContain("issue #1: no text");
  const ok = server();
  expect(await pollIssues(ok.client, config, grant("shop", true), env, quiet)).toBe(1);
});
