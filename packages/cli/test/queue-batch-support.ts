/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The set-up of the batch landing tests: the fake GitHub with its bare
// repository, a clone of it as the store, staged commits built one on the
// other (each with its staging ref), and a BatchIo that records what is
// reported and renews with a scripted `kept`.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Env } from "../src/env.ts";
import type { BatchIo, BatchItem, BatchSettled } from "../src/queue-batch-types.ts";
import type { RunnerConfig } from "../src/runner-config.ts";
import { type FakeGithub, fakeGh, git, startFakeGithub } from "./fake-github.ts";
import { GREEN, RED } from "./queue-green-support.ts";

type Obj = Record<string, unknown>;

export const BATCH = 101;
export const BRANCH = `hitmeup/batch-${BATCH}`;
const WHO = ["-c", "user.name=Queue", "-c", "user.email=queue@example.invalid"];

export interface Stand {
  fake: FakeGithub;
  dir: string;
  folder: string;
  state: string;
  cfg: RunnerConfig;
  /** The base the batch was built on. */
  base: string;
  items: BatchItem[];
  /** A commit of `file` on top of `from` in the store, with no ref. */
  commit(from: string, file: string): string;
  /** Put `main` of the remote at `sha` (a person's or an earlier pass's push). */
  setMain(sha: string): void;
  main(): string;
  /** Whether the batch branch is on the remote. */
  branchThere(): boolean;
  /** The commits whose checks were asked about, in the order first asked. */
  checked(): string[];
  /** Every check request: the commit asked about and where the batch branch was right then. */
  probes(): [string, string | undefined][];
  /** The items' checks: green, except red from item `bad` (1-based) on. */
  checks(bad?: number): void;
}

/** The fake GitHub, its repository with one commit on `main`, the store, and `n` items built in a chain. */
export function stand(n = 4): Stand {
  const fake = startFakeGithub("acme/widgets");
  const dir = mkdtempSync(join(tmpdir(), "hmu-batch-"));
  const work = join(dir, "work");
  git(dir, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "base.txt"), "base\n");
  git(work, "add", ".");
  git(work, ...WHO, "commit", "-q", "-m", "base");
  git(work, "push", "-q", fake.remote, "main:main");
  const folder = join(dir, "folder");
  git(dir, "clone", "-q", "--", fake.remote, folder);
  const state = join(dir, "state");
  mkdirSync(state);
  const cfg = {
    repos: {
      web: { url: fake.remote, base: "main", folder, github: "https://github.com/acme/widgets" },
    },
    git_env: ["HOME", "PATH"],
  } as unknown as RunnerConfig;
  fake.setRules("main", { contexts: ["build", "lint"], requirePullRequest: true });
  const base = git(folder, "rev-parse", "HEAD");
  const commit = (from: string, file: string) => {
    git(folder, "checkout", "-q", "--detach", from);
    writeFileSync(join(folder, file), `${file}\n`);
    git(folder, "add", ".");
    git(folder, ...WHO, "commit", "-q", "-m", file);
    return git(folder, "rev-parse", "HEAD");
  };
  const items: BatchItem[] = [];
  let old = base;
  for (let i = 1; i <= n; i++) {
    const head = commit(old, `t${i}.txt`);
    items.push(item(folder, fake.remote, i, old, head));
    old = head;
  }
  const tip = () => {
    const p = Bun.spawnSync(["git", "rev-parse", "--verify", "-q", `refs/heads/${BRANCH}`], {
      cwd: fake.remote,
    });
    return p.exitCode === 0 ? p.stdout.toString().trim() : undefined;
  };
  const probes: [string, string | undefined][] = [];
  fake.hooks.answered = (request) => {
    const sha = /\/commits\/([0-9a-f]+)\/check-runs/.exec(request)?.[1];
    if (sha !== undefined) probes.push([sha, tip()]);
    // As on GitHub, deleting the head branch closes its open PR.
    if (request.startsWith("DELETE ") && tip() === undefined)
      for (const p of fake.pulls)
        if (p.head === BRANCH && !p.closed && p.mergedSha === undefined) fake.closePull(p.number);
  };
  const s: Stand = {
    fake,
    dir,
    folder,
    state,
    cfg,
    base,
    items,
    commit,
    setMain: (sha) => git(folder, "push", "-q", "--force", fake.remote, `${sha}:refs/heads/main`),
    main: () => git(fake.remote, "rev-parse", "main"),
    branchThere: () => tip() !== undefined,
    probes: () => [...probes],
    checked: () => {
      const seen: string[] = [];
      for (const l of fake.log) {
        const sha = /\/commits\/([0-9a-f]+)\/check-runs/.exec(l)?.[1];
        if (sha !== undefined && !seen.includes(sha)) seen.push(sha);
      }
      return seen;
    },
    checks: (bad) => {
      s.items.forEach((it, i) => {
        fake.setRuns(it.head, bad !== undefined && i + 1 >= bad ? [...RED] : [...GREEN]);
      });
    },
  };
  s.checks();
  return s;
}

/** Item `i` (1-based): its entry as the claim hands it over, `old`, `head` and its staging ref in the store. */
export function item(folder: string, url: string, i: number, old: string, head: string): BatchItem {
  const ref = `refs/heads/hmu/queue/t-${i}/0${i}`;
  git(folder, "update-ref", ref, head);
  const entry: Obj = {
    id: 100 + i,
    fence: 1,
    name: `t#${i}`,
    title: `Ticket ${i}`,
    phase: "landing",
    batch_id: BATCH,
    batch_pos: i - 1,
    repo: { name: "web", url, base: "main" },
  };
  return { entry, old, head, ref };
}

export interface Recorded {
  io: BatchIo;
  /** Every step reported during the landing (github_waiting), with the entry's id. */
  reports: [number, Obj][];
  flaky: Obj[];
  said: string[];
  renews: () => number;
}

/** A BatchIo; `kept(n)` answers the n-th renew (1-based), by default every item holds. */
export function batchIo(
  s: Stand,
  o: { kept?: (n: number) => number; vars?: Record<string, string> } = {},
): Recorded {
  const vars: Record<string, string> = {
    HMU_GITHUB_API: s.fake.apiBase,
    HMU_GH: fakeGh(s.dir, "machine-token"),
    HMU_QUEUE_POLL_MS: "20",
    ...o.vars,
  };
  const env: Env = {
    configDir: s.dir,
    out: () => {},
    err: () => {},
    write: () => {},
    var: (name) => vars[name],
    openUrl: () => false,
    sleep: (ms) => Bun.sleep(ms),
    hostname: "test",
    prompt: () => undefined,
    now: () => Date.now(),
  };
  const r: Recorded = { reports: [], flaky: [], said: [], renews: () => n, io: undefined as never };
  let n = 0;
  r.io = {
    env,
    state: s.state,
    cfg: s.cfg,
    batchId: BATCH,
    say: (t) => r.said.push(t),
    renew: async () => ({ kept: o.kept?.(++n) ?? 99 }),
    report: async (entry, body) => {
      r.reports.push([Number(entry.id), body]);
      return {};
    },
    flaky: async (body) => {
      r.flaky.push(body);
      return {};
    },
    stopped: new Promise(() => {}),
  };
  return r;
}

/** The actions of the settled steps, in order, with the entry ids. */
export const actions = (r: BatchSettled) =>
  r.steps.map((s) => `${String(s.entry.id)}:${String(s.step.action)}`);
