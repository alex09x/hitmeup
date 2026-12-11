/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The main check lane against a real git repository and a fake server client:
// one run per new head and not inside the interval, green and red reports,
// the time limit, the fresh copy, a failed post retried, one repository
// failing beside another, and an untrusted profile said and not reported.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import { Git } from "../src/runner-git.ts";
import { type MainDeps, type MainRepo, watchMain } from "../src/worker-main-check.ts";

const git = new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });
const plain = async (dir: string, list: string[]) =>
  Git.said(await git.run(dir, undefined, list), list);

let dir: string;
let config: string;
let folder: string;
let counter: string;
let n = 0;

/** Commit a new version of a.txt in the repository's own working folder; its hash. */
async function commit(text: string): Promise<string> {
  writeFileSync(join(folder, "a.txt"), `${text}\n`);
  await plain(folder, ["add", "--all"]);
  await plain(folder, ["commit", "--quiet", "-m", text]);
  return plain(folder, ["rev-parse", "HEAD"]);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "worker-main-check-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(async () => {
  n += 1;
  config = join(dir, `cfg-${n}`);
  mkdirSync(join(config, "worker"), { recursive: true, mode: 0o700 });
  chmodSync(join(config, "worker"), 0o700);
  folder = join(dir, `repo-${n}`);
  mkdirSync(folder);
  await plain(folder, ["init", "--quiet", "-b", "main"]);
  counter = join(dir, `count-${n}`);
  writeFileSync(counter, "");
});

const runs = () => readFileSync(counter, "utf8").split("\n").filter(Boolean);

interface Sent {
  path: string;
  body: Record<string, unknown>;
}

/** A fake server client; the posts to the projects in `failing` are refused. */
function server(failing: Set<string> = new Set()) {
  const sent: Sent[] = [];
  const client = {
    call: async (_m: string, path: string, o: { body: Record<string, unknown> }) => {
      if ([...failing].some((p) => path.includes(`/projects/${p}/`)))
        throw new Error("server down");
      sent.push({ path, body: o.body });
      return {};
    },
  } as unknown as Client;
  return { client, sent };
}

/** Run a shell script as the check (the lane itself uses no shell; the test's program is sh). */
const sh = (script: string) => ["sh", "-c", script];
const count = () => `echo run >> '${counter}'`;

const repo = (argv: string[], over: Partial<MainRepo["check"]> = {}, id = "p1"): MainRepo => ({
  project: `proj-${id}`,
  project_id: id,
  repo: "web",
  branch: "main",
  has_github: false,
  check: {
    argv,
    profile: "check",
    min_interval_minutes: 5,
    timeout_s: 20,
    also_with_github: false,
    ...over,
  },
});

/** The lane's dependencies: the head of the repository's own folder. */
const deps = (over: Partial<MainDeps> = {}): MainDeps => ({
  git,
  untrusted: () => undefined,
  head: async () => ({
    mirror: join(folder, ".git"),
    sha: await plain(folder, ["rev-parse", "HEAD"]),
  }),
  root: dir,
  ...over,
});

const MIN = 60_000;
const quiet = () => {};

test("runs once for a new head, not again for it, not twice inside the interval, then for the current head", async () => {
  const first = await commit("one");
  const s = server();
  const g = repo(sh(count()));
  let t = 1_000_000;
  expect(await watchMain(s.client, config, [g], deps(), quiet, () => t)).toBe(1);
  expect(runs()).toHaveLength(1);
  expect(s.sent[0]?.body.head_sha).toBe(first);
  // The same head, long after the interval: not run again.
  t += 30 * MIN;
  expect(await watchMain(s.client, config, [g], deps(), quiet, () => t)).toBe(0);
  expect(runs()).toHaveLength(1);
  // A new head long after the interval: run at once.
  const second = await commit("two");
  t += MIN;
  expect(await watchMain(s.client, config, [g], deps(), quiet, () => t)).toBe(1);
  expect(s.sent[1]?.body.head_sha).toBe(second);
  // Another commit lands; one and two minutes on, inside the interval: not run.
  const third = await commit("three");
  t += MIN;
  expect(await watchMain(s.client, config, [g], deps(), quiet, () => t)).toBe(0);
  t += MIN;
  expect(await watchMain(s.client, config, [g], deps(), quiet, () => t)).toBe(0);
  expect(runs()).toHaveLength(2);
  // A fourth lands too; the interval has passed: the then-current head is checked, once.
  const fourth = await commit("four");
  t += 5 * MIN;
  expect(await watchMain(s.client, config, [g], deps(), quiet, () => t)).toBe(1);
  expect(runs()).toHaveLength(3);
  expect(third).not.toBe(fourth);
  expect(s.sent[2]?.body.head_sha).toBe(fourth);
  expect(s.sent[2]?.path).toBe("/v1/worker/projects/p1/repos/web/ci/base");
  t += 60 * MIN;
  expect(await watchMain(s.client, config, [g], deps(), quiet, () => t)).toBe(0);
  expect(runs()).toHaveLength(3);
});

test("exit 0 posts green with the head; a failing command posts red with the end of its output", async () => {
  const head = await commit("one");
  const s = server();
  const t = 1_000_000;
  await watchMain(s.client, config, [repo(sh("echo fine"))], deps(), quiet, () => t);
  expect(s.sent[0]?.body).toMatchObject({
    state: "green",
    head_sha: head,
    branch: "main",
    source: "stand",
  });
  const red = server();
  const cfg2 = join(dir, `cfg-red-${n}`);
  mkdirSync(join(cfg2, "worker"), { recursive: true, mode: 0o700 });
  chmodSync(join(cfg2, "worker"), 0o700);
  const script =
    "echo start; i=0; while [ $i -lt 3000 ]; do echo line-$i; i=$((i+1)); done; echo THE-END; exit 3";
  await watchMain(red.client, cfg2, [repo(sh(script))], deps(), quiet, () => t);
  const body = red.sent[0]?.body as Record<string, string>;
  expect(body).toMatchObject({
    state: "red",
    head_sha: head,
    first_red_sha: head,
    source: "stand",
  });
  expect(body.excerpt?.trimEnd().endsWith("THE-END")).toBe(true);
  expect(body.excerpt).toContain("exit status 3");
  expect(body.excerpt?.length).toBeLessThanOrEqual(12_000);
  expect(body.run_url).toBe("/v1/projects/p1/repos/web/ci/log");
  expect(body.log?.trimEnd().endsWith("THE-END")).toBe(true);
});

test("a command that outlives timeout_s is stopped and posted red with a timeout reason", async () => {
  await commit("one");
  const s = server();
  const started = Date.now();
  await watchMain(
    s.client,
    config,
    [repo(sh("echo begun; sleep 30"), { timeout_s: 1 })],
    deps(),
    quiet,
    () => 1_000_000,
  );
  expect(Date.now() - started).toBeLessThan(20_000);
  const body = s.sent[0]?.body as Record<string, string>;
  expect(body.state).toBe("red");
  expect(body.excerpt).toContain("timed out after 1 s");
  expect(body.excerpt).toContain("begun");
});

test("a program that cannot start is red with that reason", async () => {
  await commit("one");
  const s = server();
  await watchMain(
    s.client,
    config,
    [repo(["/no/such/program-xyz"])],
    deps(),
    quiet,
    () => 1_000_000,
  );
  const body = s.sent[0]?.body as Record<string, string>;
  expect(body.state).toBe("red");
  expect(body.excerpt).toContain("could not be started");
});

test("the command runs in a separate copy of the commit; the repository's own folder is not touched", async () => {
  await commit("one");
  const where = join(dir, `cwd-${n}`);
  const s = server();
  const script = `pwd > '${where}'; echo made > created.txt; echo changed > a.txt`;
  await watchMain(s.client, config, [repo(sh(script))], deps(), quiet, () => 1_000_000);
  expect(s.sent[0]?.body.state).toBe("green");
  const cwd = readFileSync(where, "utf8").trim();
  expect(cwd).not.toBe(folder);
  expect(cwd.startsWith(folder)).toBe(false);
  // The copy is gone; the folder holds its own file, no new one, and git sees no change.
  expect(existsSync(cwd)).toBe(false);
  expect(existsSync(join(folder, "created.txt"))).toBe(false);
  expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("one\n");
  expect(await plain(folder, ["status", "--porcelain"])).toBe("");
});

test("a failed post is posted again at the next tick without running again and does not start the interval", async () => {
  const head = await commit("one");
  const failing = new Set(["p1"]);
  const s = server(failing);
  const said: string[] = [];
  const g = repo(sh(count()));
  let t = 1_000_000;
  expect(
    await watchMain(
      s.client,
      config,
      [g],
      deps(),
      (l) => said.push(l),
      () => t,
    ),
  ).toBe(0);
  expect(runs()).toHaveLength(1);
  expect(said.join("\n")).toContain("posted again at the next tick");
  failing.clear();
  // One minute on, well inside the interval: the kept report goes out, the command does not run again.
  t += MIN;
  expect(await watchMain(s.client, config, [g], deps(), quiet, () => t)).toBe(1);
  expect(runs()).toHaveLength(1);
  expect(s.sent).toHaveLength(1);
  expect(s.sent[0]?.body).toMatchObject({ state: "green", head_sha: head });
  // Nothing more is owed.
  t += MIN;
  expect(await watchMain(s.client, config, [g], deps(), quiet, () => t)).toBe(0);
  expect(s.sent).toHaveLength(1);
});

test("one repository failing does not stop another", async () => {
  await commit("one");
  const failing = new Set(["bad-post"]);
  const s = server(failing);
  const said: string[] = [];
  const noHead = repo(sh(count()), {}, "no-head");
  const badPost = repo(sh(count()), {}, "bad-post");
  const good = repo(sh(count()), {}, "good");
  const d = deps({
    head: async (g) => {
      if (g.project_id === "no-head") throw new Error("fetch failed");
      return { mirror: join(folder, ".git"), sha: await plain(folder, ["rev-parse", "HEAD"]) };
    },
  });
  const sent = await watchMain(
    s.client,
    config,
    [noHead, badPost, good],
    d,
    (l) => said.push(l),
    () => 1_000_000,
  );
  expect(sent).toBe(1);
  expect(s.sent.map((x) => x.path)).toEqual(["/v1/worker/projects/good/repos/web/ci/base"]);
  expect(said.some((l) => l.includes("proj-no-head") && l.includes("fetch failed"))).toBe(true);
  expect(said.some((l) => l.includes("proj-bad-post") && l.includes("not posted"))).toBe(true);
});

test("a profile that is not trusted is said and not reported red, and nothing runs", async () => {
  await commit("one");
  const s = server();
  const said: string[] = [];
  const d = deps({ untrusted: () => 'the check profile "check" is not trusted on this machine.' });
  const g = repo(sh(count()));
  for (const t of [1_000_000, 1_000_000 + 10 * MIN])
    expect(
      await watchMain(
        s.client,
        config,
        [g],
        d,
        (l) => said.push(l),
        () => t,
      ),
    ).toBe(0);
  expect(runs()).toHaveLength(0);
  expect(s.sent).toHaveLength(0);
  // Said once, not at every tick.
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("not trusted");
});
