/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` in the modes "PR, merged by a person" and "Branch only" (no Rust
// counterpart): a fake GitHub API and its bare repository stand for GitHub, the
// project's working folder is a clone of that repository. The Queue pushes the
// commit to the Ticket's branch, opens the PR once, and watches it; the fake's
// `mergePull` is the person.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { creds, EXIT_OK } from "../src/index.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git, pass, shop } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const BRANCH = "hitmeup/site-1";
const WAIT = { HMU_QUEUE_ENDS_AFTER_WAIT: "1" };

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

const tip = (h: Harness, f: FakeGithub) =>
  g(h, f.remote, "rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`);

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
async function accepted(h: Harness, landing: string, dirty = false): Promise<Setup> {
  const fake = startFakeGithub("acme/widgets");
  const origin = await shop(h, agent(h.dir, "writer", "echo first > first.txt"), []);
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
  await setLanding(h, landing);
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

/** The first pass ends right after it reported the PR waiting; the Ticket shows the wait. */
async function waiting(h: Harness, fake: FakeGithub, head: string): Promise<Json> {
  const [ended] = await queue(h, fake, WAIT);
  expect(ended).not.toBe(EXIT_OK);
  h.out.take();
  expect(fake.pulls).toHaveLength(1);
  expect(tip(h, fake)).toBe(head);
  const t = await info(h, "site#1");
  expect(t.state).toBe("queue");
  return t.github as Json;
}

test("PR merged by a person: the Ticket waits with the PR link, then a merge makes it Done and the branch goes", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h, "pr_person");
  const gh = await waiting(h, fake, head);
  // c1: the wait names the PR; nothing is merged by the Queue, the base is untouched.
  expect([gh.state, gh.pr_number, gh.landing]).toEqual(["waiting", 1, "pr_person"]);
  expect(String(gh.pr_url)).toBe("https://github.com/acme/widgets/pull/1");
  expect(fake.pulls[0]?.head).toBe(BRANCH);
  expect(g(h, fake.remote, "rev-parse", "main")).not.toBe(head);
  // A person merges (a commit of GitHub's own, not the PR's commit): the Ticket is Done.
  fake.mergePull(1, "squash");
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  const t = await info(h, "site#1");
  expect(t.state).toBe("done");
  expect((t.github as Json).state).toBe("merged");
  expect(refs(h, fake)).toEqual(["refs/heads/main"]);
  // c4: the clean folder's base moved to GitHub's new base head.
  const landed = g(h, fake.remote, "rev-parse", "main");
  expect(landed).not.toBe(head);
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(landed);
  expect(git(folder, ["status", "--porcelain=v1"])).toBe("");
  expect(new Set(fake.tokens)).toEqual(new Set(["machine-token"]));
  // c3: still the one PR.
  expect(fake.pulls).toHaveLength(1);
  fake.stop();
});

test("a merge while the Queue watches finishes the Ticket", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h, "pr_person");
  const first = queue(h, fake);
  await until("the PR", () => fake.pulls.length === 1 && tip(h, fake) === head);
  fake.mergePull(1, "merge");
  const [status, said] = await first;
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect((await info(h, "site#1")).state).toBe("done");
  expect(refs(h, fake)).toEqual(["refs/heads/main"]);
  const landed = g(h, fake.remote, "rev-parse", "main");
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(landed);
  expect(fake.pulls).toHaveLength(1);
  fake.stop();
});

test("a PR closed without merge returns the Ticket with that reason", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h, "pr_person");
  const base = g(h, fake.remote, "rev-parse", "main");
  const first = queue(h, fake);
  await until("the PR", () => fake.pulls.length === 1 && tip(h, fake) === head);
  fake.closePull(1);
  const [status, said] = await first;
  expect(status).toBe(EXIT_OK);
  expect(said).not.toContain("site#1: done");
  // c2: the Ticket returns (to a person, as a closed PR is a person's decision) with the reason; the base did not move.
  const t = await info(h, "site#1");
  expect(t.state).toBe("review");
  expect(String(t.note)).toContain("closed without merge");
  expect(String((t.github as Json).why)).toContain("closed without merge");
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(base);
  fake.stop();
});

test("a restart while a person has not merged yet resumes the same PR and opens no second one", async () => {
  const h = await Harness.start();
  const { fake, head } = await accepted(h, "pr_person");
  await waiting(h, fake, head);
  // The next Queue takes the same landing back and watches the same PR until a person merges it.
  const calls = fake.tokens.length;
  const second = queue(h, fake);
  await until("the second Queue to look at GitHub", () => fake.tokens.length > calls + 6);
  expect(fake.pulls).toHaveLength(1);
  fake.mergePull(1, "merge");
  const [status, said] = await second;
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect(fake.pulls).toHaveLength(1);
  expect((await info(h, "site#1")).state).toBe("done");
  fake.stop();
});

test("a folder with uncommitted changes is left as it is after a person's merge, and the Ticket says so", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h, "pr_person", true);
  const before = {
    main: git(folder, ["rev-parse", "refs/heads/main"]),
    status: git(folder, ["status", "--porcelain=v1"]),
    readme: readFileSync(join(folder, "README.md"), "utf8"),
    notes: readFileSync(join(folder, "notes.txt"), "utf8"),
  };
  await waiting(h, fake, head);
  fake.mergePull(1, "squash");
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  const t = await info(h, "site#1");
  expect(t.state).toBe("done");
  expect(g(h, fake.remote, "rev-parse", "main")).not.toBe(before.main);
  // c4: the folder is exactly as it was, and the Ticket carries the note.
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(before.main);
  expect(git(folder, ["status", "--porcelain=v1"])).toBe(before.status);
  expect(readFileSync(join(folder, "README.md"), "utf8")).toBe(before.readme);
  expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe(before.notes);
  expect(String((t.github as Json).folder_note)).toContain("uncommitted changes");
  fake.stop();
});

test.skipIf(!writeTree)(
  "a base that moves while the PR is open is rebuilt on and the same branch and PR carry it",
  async () => {
    const h = await Harness.start();
    const { fake, head } = await accepted(h, "pr_person");
    const first = queue(h, fake);
    await until("the PR", () => fake.pulls.length === 1 && tip(h, fake) === head);
    const lead = join(h.dir, "lead");
    git(h.dir, ["clone", "--quiet", "--", fake.remote, lead]);
    writeFileSync(join(lead, "lead.txt"), "lead\n");
    git(lead, ["add", "--all"]);
    git(lead, ["commit", "--quiet", "-m", "Lead"]);
    git(lead, ["push", "--quiet", fake.remote, "HEAD:main"]);
    const moved = git(lead, ["rev-parse", "HEAD"]);
    expect((await first)[0]).toBe(EXIT_OK);
    expect((await info(h, "site#1")).state).toBe("queue");
    const second = queue(h, fake);
    await until("a new commit on the branch", () => tip(h, fake) !== head);
    expect(g(h, fake.remote, "merge-base", "--is-ancestor", moved, tip(h, fake))).toBe("");
    await until("the PR to be watched again", () => fake.pulls.length === 1);
    fake.mergePull(1, "merge");
    const [status, said] = await second;
    expect([status, said]).toEqual([EXIT_OK, expect.stringContaining("site#1: done")]);
    expect(fake.pulls).toHaveLength(1);
    expect((await info(h, "site#1")).state).toBe("done");
    expect(g(h, fake.remote, "ls-tree", "--name-only", "main")).toContain("lead.txt");
    fake.stop();
  },
);

test("Branch only pushes the commit to the Ticket's branch, opens no PR, keeps the branch and finishes the Ticket", async () => {
  const h = await Harness.start();
  const { fake, folder, head } = await accepted(h, "branch");
  const base = g(h, fake.remote, "rev-parse", "main");
  const before = git(folder, ["rev-parse", "refs/heads/main"]);
  const [status, said] = await queue(h, fake);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  // c5: the commit is on the branch, no PR, the base and the folder are where they were.
  expect(tip(h, fake)).toBe(head);
  expect(fake.pulls).toHaveLength(0);
  expect(refs(h, fake).sort()).toEqual([`refs/heads/${BRANCH}`, "refs/heads/main"]);
  expect(g(h, fake.remote, "rev-parse", "main")).toBe(base);
  const t = await info(h, "site#1");
  expect(t.state).toBe("done");
  const gh = t.github as Json;
  expect([gh.state, gh.branch, gh.branch_url, gh.pr_number]).toEqual([
    "branch",
    BRANCH,
    `https://github.com/acme/widgets/tree/${BRANCH}`,
    null,
  ]);
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(before);
  expect(gh.folder_note ?? null).toBeNull();
  expect(git(folder, ["for-each-ref", "refs/heads/hmu/queue"])).toBe("");
  fake.stop();
});
