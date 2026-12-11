/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Helpers of runner-review-launch.test.ts: a fake tool, a store with a
// candidate, and a review Job of a given agent. No state of their own.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { Job } from "../src/runner-job.ts";

const never = new Promise<string>(() => {});
export const OWNER = { name: "Test Owner", email: "owner@example.org" };

/**
 * The fake tool's program, run by bun. `env`: what it sees (its whole environment
 * and the named variables). `net`: a real HTTP request to $FAKETOOL_ENDPOINT.
 * Anything else: it fails with output on both streams, one of them with a secret.
 */
export function toolScript(names: string[]): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const cp = require("node:child_process");
const [mode, tag] = [process.argv[2], process.env.FAKETOOL_TAG];
const save = (v) => fs.writeFileSync(process.env.TOOLREC + "/" + tag + "-" + mode + ".json", JSON.stringify(v));
const git = (...a) => cp.spawnSync("git", a, { encoding: "utf8" });
if (mode === "env") {
  const names = ${JSON.stringify(names)};
  save({
    all: process.env,
    env: Object.fromEntries(names.map((k) => [k, process.env[k] ?? null])),
    cwd: fs.realpathSync(process.cwd()),
    inside: git("rev-parse", "--is-inside-work-tree").stdout.trim(),
    status: git("status", "--porcelain").stdout,
  });
} else if (mode === "net") {
  fetch(process.env.FAKETOOL_ENDPOINT, { headers: { "x-tag": tag } })
    .then((r) => r.text())
    .then((body) => save({ body }), (e) => { console.error("faketool: cannot connect: " + e.message); process.exit(2); });
} else {
  console.log("faketool: the endpoint refused the call");
  console.error("faketool: sign-in refused, SERVICE_TOKEN=" + process.env.SYNTH_SERVICE_TOKEN);
  process.exit(3);
}
`;
}

export async function git(cwd: string, list: string[]): Promise<string> {
  const g = new Git(["PATH", "HOME"], OWNER);
  return Git.said(await g.run(cwd, undefined, list), list).trim();
}

/** A bare store under `d` with two commits on main: its path, the first commit and the head. */
export async function origin(d: string): Promise<[string, string, string]> {
  const seed = join(d, "seed");
  mkdirSync(seed);
  await git(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await git(seed, ["add", "--all"]);
  await git(seed, ["commit", "--quiet", "-m", "first"]);
  const base = await git(seed, ["rev-parse", "HEAD"]);
  writeFileSync(join(seed, "page.txt"), "the page\n");
  await git(seed, ["add", "--all"]);
  await git(seed, ["commit", "--quiet", "-m", "second"]);
  const head = await git(seed, ["rev-parse", "HEAD"]);
  await git(d, ["clone", "--quiet", "--bare", "--", seed, join(d, "origin.git")]);
  return [join(d, "origin.git"), base, head];
}

export type Seen = { state?: string; output?: string; title?: string };

/** `catalog`: an agent of the machine's catalog; `role`: the role policy's session options. */
export type Agent = { catalog?: boolean; role?: Record<string, string> };

/** What a review Job needs of the store and the profile. */
export type Store = { url: string; base: string; head: string; digest: string; checks: string[][] };

export function reviewJob(
  s: Store,
  argv: string[],
  protocol: string | undefined,
  seen: Seen[],
  state: string,
  agent: Agent = {},
): Job {
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: argv,
      repos: { web: { url: s.url, base: "main" } },
      profiles: { web: { rev: 1, sha256: s.digest } },
      git_env: ["PATH", "HOME"],
      ...(protocol !== undefined ? { protocol } : {}),
      ...(agent.role !== undefined ? { session_options: agent.role } : {}),
    }),
    "A",
    true,
  );
  const handoff = {
    run: { id: "R-review", purpose: "review", ref: "refs/heads/hmu/web-1/r1", fence: 1 },
    repo: { name: "web", url: s.url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks: s.checks, timeout_s: 60 },
    author: OWNER,
    ticket: {
      name: "web#1",
      title: "The page",
      text: "x",
      criteria: [{ id: "c1", text: "it opens" }],
      fix_round: 0,
    },
    request: { code: "web", title: "Site", text: "a site" },
    candidate: { id: "C1", base_sha: s.base, head_sha: s.head, ref: "refs/heads/main" },
    previous: null,
  };
  return new Job({
    cfg,
    state,
    addr: "shop/agent",
    handoff,
    argv,
    managed: false,
    ...(agent.catalog ? { catalog: true } : {}),
    cancel: never,
    activity: (_s: unknown, e: Seen[]) => {
      seen.push(...e);
    },
  } as ConstructorParameters<typeof Job>[0]);
}
