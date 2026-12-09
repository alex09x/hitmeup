/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the tests of `hmu queue` in the modes "PR, merged by a person" and "Branch
// only" share: a Ticket built in a clone of the fake GitHub's repository, a pass of
// the Queue against that fake, and the waits and failure messages that show what a
// pass said (exit code, stdout, stderr) and the state of the fake and the Ticket.

import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { creds, EXIT_OK } from "../src/index.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";
import type { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git, pass, shop } from "./runner-support.ts";

export type Json = Record<string, unknown>;

export const BRANCH = "hitmeup/site-1";
export const WAIT = { HMU_QUEUE_ENDS_AFTER_WAIT: "1" };
/** The request with which a pass looks at the PRs of the Ticket's branch. */
export const LOOK = "GET /repos/acme/widgets/pulls?state=all";

export const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;

export const writeTree = (() => {
  const m = /(\d+)\.(\d+)/.exec(Bun.spawnSync(["git", "--version"]).stdout.toString());
  return m !== null && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
})();

/** git on the bare repository `dir`. */
export const g = (h: Harness, dir: string, ...args: string[]) =>
  git(h.dir, ["--git-dir", dir, ...args]);

export const refs = (h: Harness, f: FakeGithub) =>
  g(h, f.remote, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);

export const tip = (h: Harness, f: FakeGithub) =>
  g(h, f.remote, "rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`);

/** `read()`, or why it could not be read: a missing ref must not replace the rest of a failure message. */
function attempt(read: () => string): string {
  try {
    return read();
  } catch (e) {
    return `unreadable: ${(e as Error).message}`;
  }
}

/** The branch tip, or "" while the branch does not exist. */
export function tipNow(h: Harness, f: FakeGithub): string {
  try {
    return tip(h, f);
  } catch {
    return "";
  }
}

export interface Setup {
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
export async function accepted(h: Harness, landing: string, dirty = false): Promise<Setup> {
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

/** A pass: its exit code (or "still running"), stdout and stderr. */
export type Pass = readonly [number | string, string, string];

export const queue = async (h: Harness, fake: FakeGithub, more: Record<string, string> = {}) => {
  const status = await h.run(["--as", "shop/lander", "queue", "--once"], {
    ...h.vars,
    HMU_WORKER_ANY_OS: "1",
    HMU_GITHUB_API: fake.apiBase,
    HMU_GH: fakeGh(h.dir, "machine-token"),
    ...more,
  });
  return [status, h.out.take(), h.err.take()] as const;
};

/** What a pass did, and the state of the fake GitHub and the Ticket right now, for a failure message. */
export async function explain(h: Harness, fake: FakeGithub, pass: Pass): Promise<string> {
  const [status, said, err] = pass;
  const t: Json = await info(h, "site#1").catch((e: Error) => ({ unreadable: e.message }));
  const pulls = fake.pulls.map((p) => ({ ...p }));
  const tips = {
    branch: attempt(() => tip(h, fake)),
    base: attempt(() => g(h, fake.remote, "rev-parse", "main")),
  };
  return [
    `exit code: ${status}`,
    `stdout: ${JSON.stringify(said)}`,
    `stderr: ${JSON.stringify(err)}`,
    `fake GitHub pulls: ${JSON.stringify(pulls)}`,
    `branch tip and base head: ${JSON.stringify(tips)}`,
    `Ticket: ${JSON.stringify({ state: t.state, note: t.note, github: t.github })}`,
    `fake GitHub requests, in order:\n${fake.log.join("\n")}`,
  ].join("\n");
}

/** The pass did not finish the Ticket: fail with what it said and the state it left. */
export async function mustFinish(
  h: Harness,
  fake: FakeGithub,
  pass: Pass,
  what: string,
): Promise<void> {
  if (pass[0] !== EXIT_OK || !pass[1].includes("site#1: done"))
    throw new Error(`${what}\n${await explain(h, fake, pass)}`);
}

/** Wait until `done()` holds; the test fails instead of hanging. */
export async function until(what: string, done: () => boolean): Promise<void> {
  const end = Date.now() + 60_000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await Bun.sleep(20);
  }
}

/**
 * Wait until `done()` holds while `pass` runs. The test fails instead of hanging, and a
 * failure, whether the pass ended first or the wait ran out, shows the pass's exit code,
 * stdout and stderr.
 */
export async function untilPass(
  h: Harness,
  fake: FakeGithub,
  pass: Promise<Pass>,
  what: string,
  done: () => boolean,
): Promise<void> {
  const ended: { pass?: Pass } = {};
  void pass.then((r) => {
    ended.pass = r;
  });
  const end = Date.now() + 60_000;
  while (!done()) {
    if (ended.pass !== undefined)
      throw new Error(`the pass ended before ${what}\n${await explain(h, fake, ended.pass)}`);
    if (Date.now() > end) {
      const now: Pass = ["still running", h.out.text, h.err.text];
      throw new Error(`waited too long for ${what}\n${await explain(h, fake, now)}`);
    }
    await Bun.sleep(20);
  }
}

/** The first pass ends right after it reported the PR waiting; the Ticket shows the wait. */
export async function waiting(h: Harness, fake: FakeGithub, head: string): Promise<Json> {
  const [ended] = await queue(h, fake, WAIT);
  expect(ended).not.toBe(EXIT_OK);
  h.out.take();
  expect(fake.pulls).toHaveLength(1);
  expect(tip(h, fake)).toBe(head);
  const t = await info(h, "site#1");
  expect(t.state).toBe("queue");
  return t.github as Json;
}

/**
 * A first pass opens the PR; a person then pushes a commit to the base; the pass sees the
 * base moved and ends, the entry goes back for a rebuild. Returns the new base head.
 */
export async function baseMoves(h: Harness, fake: FakeGithub, head: string): Promise<string> {
  const first = queue(h, fake);
  await untilPass(
    h,
    fake,
    first,
    "the PR",
    () => fake.pulls.length === 1 && tipNow(h, fake) === head,
  );
  const lead = join(h.dir, "lead");
  git(h.dir, ["clone", "--quiet", "--", fake.remote, lead]);
  writeFileSync(join(lead, "lead.txt"), "lead\n");
  git(lead, ["add", "--all"]);
  git(lead, ["commit", "--quiet", "-m", "Lead"]);
  git(lead, ["push", "--quiet", fake.remote, "HEAD:main"]);
  const moved = git(lead, ["rev-parse", "HEAD"]);
  const result = await first;
  if (result[0] !== EXIT_OK)
    throw new Error(`the first pass did not end well\n${await explain(h, fake, result)}`);
  expect((await info(h, "site#1")).state).toBe("queue");
  return moved;
}
