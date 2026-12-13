/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` in the mode "PR, land on green checks" (no Rust counterpart): a fake
// GitHub API and its bare repository stand for GitHub, the project's working folder
// is a clone of that repository. The landing commit goes to the Ticket's branch,
// a PR is opened once, and only when the required checks of that exact commit are
// green does the same commit move the base by fast-forward.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { creds, EXIT_OK } from "../src/index.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { agent, git, pass, shop } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const BRANCH = "hitmeup/site-1";
const GREEN = [{ name: "build", status: "completed", conclusion: "success" }] as const;
const RED = [
  { name: "build", status: "completed", conclusion: "success" },
  { name: "lint", status: "completed", conclusion: "failure" },
] as const;

const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;

const writeTree = (() => {
  const m = /(\d+)\.(\d+)/.exec(Bun.spawnSync(["git", "--version"]).stdout.toString());
  return m !== null && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
})();

/** git on the bare repository `dir`. */
const g = (h: Harness, dir: string, ...args: string[]) => git(h.dir, ["--git-dir", dir, ...args]);

const refs = (h: Harness, f: FakeGithub) =>
  g(h, f.remote, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);

interface Setup {
  fake: FakeGithub;
  folder: string;
  head: string;
}

async function setLanding(h: Harness, landing: string): Promise<void> {
  const r = await fetch(`${h.srv.url}/v1/projects/shop/repos/web/link`, {
    method: "PUT",
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.load(h.configDir())?.token}`,
    },
    body: JSON.stringify({ landing }),
  });
  expect(r.status).toBe(200);
}

/** Ticket site#1 built in a clone of the fake GitHub's repository, accepted, the Queue enrolled on it. */
async function accepted(h: Harness, dirty = false): Promise<Setup> {
  const fake = startFakeGithub("acme/widgets");
  const origin = await shop(h, agent(h.dir, "writer", "echo first > first.txt"), []);
  // The fake's repository holds what the project's remote holds; the folder is cloned from it.
  g(h, origin, "push", "--quiet", fake.remote, "main:main");
  const folder = join(h.dir, "workspace", "web");
  mkdirSync(join(h.dir, "workspace"), { recursive: true });
  git(h.dir, ["clone", "--quiet", "--", fake.remote, folder]);
  if (dirty) {
    writeFileSync(join(folder, "README.md"), "# edited, not committed\n");
    writeFileSync(join(folder, "notes.txt"), "untracked\n");
  }
  const runner = join(h.configDir(), "runner", "shop", "builder.json");
  const rcfg = JSON.parse(readFileSync(runner, "utf8")) as Json;
  ((rcfg.repos as Record<string, Json>).web as Json).folder = folder;
  writeFileSync(runner, JSON.stringify(rcfg));
  expect((await pass(h))[0]).toBe(EXIT_OK);
  await setLanding(h, "pr_green");
  const v = await info(h, "site#1");
  await ok(h, ["-p", "shop", "ticket", "accept", "site#1", "--if-rev", String(v.rev)]);
  await ok(h, ["-p", "shop", "agent", "new", "lander"]);
  await ok(h, ["agent", "enroll", "shop/lander"]);
  await ok(h, ["-p", "shop", "group", "add", "dev", "lander"]);
  const k = JSON.parse(
    readFileSync(join(h.configDir(), "agents/shop", "lander.json"), "utf8"),
  ) as Json;
  await ok(h, [
    ...["-p", "shop", "queue", "enroll", "lander", "--repo", "web"],
    ...["--device", String(k.device_id)],
  ]);
  const profile = JSON.parse(
    await ok(h, ["-p", "shop", "--json", "profile", "show", "web"]),
  ) as Json;
  const file = join(h.configDir(), "queue/shop/lander.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      agent_id: k.agent_id,
      repo: "web",
      url: origin,
      base: "main",
      github: "https://github.com/acme/widgets",
      folder,
      profiles: { web: { rev: profile.rev, sha256: profile.sha256 } },
      git_env: ["HOME", "PATH"],
    }),
  );
  const runs = (await info(h, "site#1")).runs as Json[];
  return { fake, folder, head: String((runs[0] as Json).head_sha) };
}

const queue = async (h: Harness, fake: FakeGithub, more: Record<string, string> = {}) => {
  const status = await h.run(["--as", "shop/lander", "queue", "--once"], {
    ...h.vars,
    HMU_WORKER_ANY_OS: "1",
    HMU_GITHUB_API: fake.apiBase,
    HMU_GH: fakeGh(h.dir, "machine-token"),
    ...more,
  });
  return [status, h.out.take()] as const;
};

/** Wait until `done()` holds; the test fails instead of hanging. */
async function until(what: string, done: () => boolean): Promise<void> {
  const end = Date.now() + 60_000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await Bun.sleep(20);
  }
}

const tip = (h: Harness, f: FakeGithub) =>
  g(h, f.remote, "rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`);

test("green required checks fast-forward the base to the PR's commit, merge the PR and finish the Ticket", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h);
  const base = g(h, fake.remote, "rev-parse", "main");
  fake.setRules("main", { contexts: ["build"], requirePullRequest: true });
  // Only the required check counts: a failing check that is not required does not hold the landing.
  fake.setRuns(head, [...GREEN, { name: "optional", status: "completed", conclusion: "failure" }]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  // c1: the base is the commit the PR was for, the PR is merged, the Ticket is Done.
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(head);
  expect(g(h, fake.remote, "merge-base", "--is-ancestor", base, head)).toBe("");
  expect(fake.pulls).toHaveLength(1);
  expect(fake.pulls[0]?.head).toBe(BRANCH);
  const t = await info(h, "site#1");
  expect(t.state).toBe("done");
  const gh = t.github as Json;
  expect([gh.state, gh.pr_number, gh.pr_url]).toEqual([
    "merged",
    1,
    "https://github.com/acme/widgets/pull/1",
  ]);
  // The machine's own login was used for every call, nothing else.
  expect(new Set(fake.tokens)).toEqual(new Set(["machine-token"]));
  // c5: the Ticket's branch is gone and nothing else is left; the folder follows the base.
  expect(refs(h, fake)).toEqual(["refs/heads/main"]);
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(head);
  expect(git(folder, ["status", "--porcelain=v1"])).toBe("");
  expect(git(folder, ["for-each-ref", "refs/heads/hmu/queue"])).toBe("");
  fake.stop();
});

/** The commit message of `ref` in the fake GitHub's repository. */
const message = (h: Harness, f: FakeGithub, ref: string) =>
  g(h, f.remote, "show", "-s", "--format=%B", ref);

/** Mark the Request of the Ticket as the one made from issue #`n`. */
function fromIssue(h: Harness, n: number): void {
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path);
  try {
    c.run("UPDATE work_requests SET issue_repo='acme/widgets', issue_number=?1", [n]);
  } finally {
    c.close();
  }
}

test("the landed commit of an issue Request has 'Fixes #N' once, after the Ticket line", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  fromIssue(h, 8);
  fake.setRules("main", { contexts: ["build"], requirePullRequest: true });
  // The commit is made again with the line: the checks are reported for that one.
  const first = queue(h, fake);
  await until("the PR", () => fake.pulls.length === 1);
  await until("the commit with the line", () => tip(h, fake) !== "" && tip(h, fake) !== head);
  fake.setRuns(tip(h, fake), [...GREEN]);
  const [status] = await first;
  expect(status).toBe(EXIT_OK);
  expect(g(h, fake.remote, "rev-parse", "main")).not.toBe(head);
  const text = message(h, fake, "main");
  expect(text.match(/Fixes #8/g)).toHaveLength(1);
  expect(text).toMatch(/\n\nTicket: site#1\nFixes #8$/);
  expect(text).not.toMatch(/Co-Authored-By|Generated with/i);
  expect(g(h, fake.remote, "rev-list", "--count", "main^..main")).toBe("1");
  fake.stop();
});

test("a Ticket of a Request that is not from an issue lands without a 'Fixes' line", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  fake.setRules("main", { contexts: ["build"], requirePullRequest: true });
  fake.setRuns(head, [...GREEN]);
  const [status] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(head);
  expect(message(h, fake, "main")).not.toContain("Fixes");
  fake.stop();
});

test("a red required check returns the Ticket with the failing check's name and leaves the base", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  const base = g(h, fake.remote, "rev-parse", "main");
  fake.setRules("main", { contexts: ["build", "lint"], requirePullRequest: true });
  fake.setRuns(head, [...RED]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).not.toContain("site#1: done");
  // The Ticket waits for a person with the failed required check's name.
  const t = await info(h, "site#1");
  expect(t.state).toBe("review");
  expect(t.waits).toBe("person");
  expect(String(t.note)).toContain("lint");
  expect(String(t.note)).not.toContain("build,");
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(base);
  expect(fake.pulls).toHaveLength(1);
  expect(((t.github as Json).why as string).includes("lint")).toBe(true);
  fake.stop();
});

test.skipIf(!writeTree)(
  "a base that moves while the checks run is rebuilt on, the same branch is pushed again and it lands",
  async () => {
    const h = await Harness.start();
    const { fake, folder, head } = await accepted(h);
    fake.setRules("main", { contexts: ["build"], requirePullRequest: true });
    // A passing check on the first SHA cannot clear the wait for a rebuilt SHA.
    const first = queue(h, fake);
    await until("the PR", () => fake.pulls.length === 1);
    await until("the branch", () => tip(h, fake) === head);
    const lead = join(h.dir, "lead");
    git(h.dir, ["clone", "--quiet", "--", fake.remote, lead]);
    writeFileSync(join(lead, "lead.txt"), "lead\n");
    git(lead, ["add", "--all"]);
    git(lead, ["commit", "--quiet", "-m", "Lead"]);
    git(lead, ["push", "--quiet", fake.remote, "HEAD:main"]);
    const moved = git(lead, ["rev-parse", "HEAD"]);
    expect((await first)[0]).toBe(EXIT_OK);
    // The base is the lead's; the entry waits to be rebuilt.
    expect(g(h, fake.remote, "rev-parse", "main")).toBe(moved);
    expect((await info(h, "site#1")).state).toBe("queue");
    // The next pass builds on the new base, pushes the same branch, and lands once its checks are green.
    const second = queue(h, fake);
    await until("a new commit on the branch", () => tip(h, fake) !== head);
    const rebuilt = tip(h, fake);
    expect(g(h, fake.remote, "merge-base", "--is-ancestor", moved, rebuilt)).toBe("");
    fake.setRuns(head, [...GREEN]);
    await until(
      "two reads of the rebuilt commit's checks",
      () => fake.log.filter((l) => l.includes(`/commits/${rebuilt}/check-runs`)).length >= 2,
    );
    expect(g(h, fake.remote, "rev-parse", "main")).toBe(moved);
    fake.setRuns(rebuilt, [...GREEN]);
    const [status, said] = await second;
    expect(status).toBe(EXIT_OK);
    expect(said).toContain("site#1: done");
    // c3: the commit built on the lead's base landed, through the one PR of the one branch.
    expect(g(h, fake.remote, "rev-parse", "main")).toBe(rebuilt);
    const tree = g(h, fake.remote, "ls-tree", "--name-only", rebuilt);
    expect(tree).toContain("lead.txt");
    expect(tree).toContain("first.txt");
    expect(fake.pulls).toHaveLength(1);
    expect((await info(h, "site#1")).state).toBe("done");
    expect(refs(h, fake)).toEqual(["refs/heads/main"]);
    expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(rebuilt);
    fake.stop();
  },
);

test("a restart while the PR waits resumes it and opens no second PR", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  fake.setRules("main", { contexts: ["build"], requirePullRequest: true });
  // The first Queue ends right after it reported the PR waiting.
  const [ended] = await queue(h, fake, { HMU_QUEUE_ENDS_AFTER_WAIT: "1" });
  expect(ended).not.toBe(EXIT_OK);
  h.out.take();
  expect(fake.pulls).toHaveLength(1);
  const waiting = await info(h, "site#1");
  expect(waiting.state).toBe("queue");
  const gh = waiting.github as Json;
  expect([gh.state, gh.pr_number]).toEqual(["waiting", 1]);
  expect(String(gh.pr_url)).toBe("https://github.com/acme/widgets/pull/1");
  expect(tip(h, fake)).toBe(head);
  // The next Queue takes the same landing back, finds the same PR, and lands when the checks pass.
  fake.setRuns(head, [...GREEN]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect(fake.pulls).toHaveLength(1);
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(head);
  expect((await info(h, "site#1")).state).toBe("done");
  fake.stop();
});

test("a folder with uncommitted changes is left as it is after a green landing, and the Ticket says so", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h, true);
  const before = {
    main: git(folder, ["rev-parse", "refs/heads/main"]),
    status: git(folder, ["status", "--porcelain=v1"]),
    readme: readFileSync(join(folder, "README.md"), "utf8"),
    notes: readFileSync(join(folder, "notes.txt"), "utf8"),
  };
  fake.setRuns(head, [...GREEN]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  const t = await info(h, "site#1");
  expect(t.state).toBe("done");
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(head);
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(before.main);
  expect(git(folder, ["status", "--porcelain=v1"])).toBe(before.status);
  expect(readFileSync(join(folder, "README.md"), "utf8")).toBe(before.readme);
  expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe(before.notes);
  expect(String((t.github as Json).folder_note)).toContain("uncommitted changes");
  expect(refs(h, fake)).toEqual(["refs/heads/main"]);
  fake.stop();
});

test("a GitHub that answers with errors for a while does not end the wait", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h);
  fake.setRuns(head, [...GREEN]);
  // The API is cut for the first calls of the wait: the fake answers 500 until it has been asked a few times.
  const real = fake.apiBase;
  let fails = 3;
  const flaky = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.includes("/check-runs") && fails > 0) {
        fails--;
        return new Response('{"message":"Server Error"}', { status: 502 });
      }
      const body = req.method === "GET" || req.method === "DELETE" ? null : await req.text();
      return fetch(`${real}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        body,
      });
    },
  });
  try {
    const [status, said] = await queue(h, { ...fake, apiBase: `http://127.0.0.1:${flaky.port}` });
    expect(status).toBe(EXIT_OK);
    expect(said).toContain("GitHub gave no answer");
    expect(said).toContain("site#1: done");
    expect(g(h, fake.remote, "rev-parse", "main")).toBe(head);
  } finally {
    void flaky.stop(true);
    fake.stop();
  }
});
