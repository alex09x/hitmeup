/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One Run of each kind (build, review, shape, candidate check, coordinate)
// that ends by success or by failure, with an end-of-run setting, for
// runner-end-every-kind.test.ts.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import type { Runner } from "../src/runner.ts";
import { build } from "../src/runner-build.ts";
import { parseRunnerConfig, type RunnerConfig } from "../src/runner-config.ts";
import { coordinatePass } from "../src/runner-coordinate.ts";
import type { EndCommandOptions, EndOfRun } from "../src/runner-end-command.ts";
import { Git } from "../src/runner-git.ts";
import { transport } from "../src/runner-git-author.ts";
import { Job } from "../src/runner-job.ts";
import { clean, runDir } from "../src/runner-place.ts";
import { reviewRun, shapeRun } from "../src/runner-purpose.ts";
import { useStore } from "../src/runner-store.ts";

/** Real paths: the command gets real paths (macOS /var is a link). */
export const root = realpathSync(mkdtempSync(join(tmpdir(), "hmu-end-kinds-")));
const never = new Promise<string>(() => {});
// Shared by every test file of the process that imports this module: removed at the exit.
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
export const OWNER = { name: "Test Owner", email: "owner@example.org" };
export const ENV = ["PATH", "HOME"];

export const sh = async (cwd: string, list: string[]) => {
  const g = new Git(ENV, OWNER);
  return Git.said(await g.run(cwd, undefined, list), list).trim();
};

/** A bare origin with two commits on main: its path, the first commit and the head. */
async function origin(): Promise<[string, string, string]> {
  const seed = join(root, "seed");
  mkdirSync(seed);
  await sh(seed, ["init", "--quiet", "-b", "main"]);
  // The identity and the branch are the fixture's own, not the machine's.
  await sh(seed, ["config", "user.name", OWNER.name]);
  await sh(seed, ["config", "user.email", OWNER.email]);
  await sh(seed, ["config", "init.defaultBranch", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await sh(seed, ["add", "--all"]);
  await sh(seed, ["commit", "--quiet", "-m", "first"]);
  const first = await sh(seed, ["rev-parse", "HEAD"]);
  writeFileSync(join(seed, "page.txt"), "the page\n");
  await sh(seed, ["add", "--all"]);
  await sh(seed, ["commit", "--quiet", "-m", "second"]);
  const second = await sh(seed, ["rev-parse", "HEAD"]);
  await sh(root, ["clone", "--quiet", "--bare", "--", seed, join(root, "origin.git")]);
  return [join(root, "origin.git"), first, second];
}

export const [url, base, head] = await origin();

/** What one Run of a kind left: where its folder is, and how its final cleanup goes. */
export type Ran = {
  state: string;
  /** The Run folder. */
  dir: string;
  /** The Run's final cleanup; none for a coordinator job, which ends its own copy. */
  final?: () => Promise<void>;
  /** How the Run ended, as its own result says (an error it threw is a failure). */
  ended: "success" | "failure" | "neither";
  /** What it ended with, for the message of a failed case. */
  said: string;
};

/** A way to run one kind: `ok` ends it by success, else by failure. */
export type Kind = (ok: boolean, end: EndCommandOptions & { setting: EndOfRun }) => Promise<Ran>;

let n = 0;
const fresh = () => join(root, `state${n++}`);

export function cfgFor(command: string[], checks: string[][]): RunnerConfig {
  return parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command,
      repos: { web: { url, base: "main" } },
      profiles: { web: { rev: 1, sha256: work.profileDigest("web", 1, "web", checks, 60) } },
      git_env: ENV,
    }),
    "A",
    true,
  );
}

export function handoffOf(
  id: string,
  purpose: string,
  checks: string[][],
): Record<string, unknown> {
  return {
    run: { id, purpose, ref: "refs/heads/hmu/web-1/r1", fence: 1 },
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
    profiles: [{ name: "web", rev: 1, sha256: work.profileDigest("web", 1, "web", checks, 60) }],
    author: OWNER,
    ticket: {
      name: "web#1",
      title: "The page",
      text: "x",
      criteria: [{ id: "c1", text: "it opens" }],
      fix_round: 0,
    },
    request: { code: "web", title: "Site", text: "a site" },
    shape: {},
    candidate: { id: "C1", base_sha: base, head_sha: head, ref: "refs/heads/main" },
    previous: null,
  };
}

/**
 * A Run of `purpose` whose agent runs `script`; its final cleanup is `clean`.
 * `run` says whether the Run's own result is a success, and what it was.
 */
function viaJob(
  id: string,
  purpose: string,
  script: string,
  checks: string[][],
  run: (job: Job) => Promise<[boolean, unknown]>,
): Kind {
  return async (_ok, end) => {
    const state = fresh();
    const cfg = cfgFor(["sh", "-c", `cat > /dev/null; ${script}`], checks);
    const handoff = handoffOf(id, purpose, checks);
    const job = new Job({
      cfg,
      state,
      addr: "shop/agent",
      handoff,
      argv: cfg.command,
      managed: false,
      cancel: never,
      end,
    });
    let ended: Ran["ended"];
    let said: string;
    try {
      const [good, value] = await run(job);
      ended = good ? "success" : "failure";
      said = JSON.stringify(value);
    } catch (e) {
      // A Run that throws ends by failure: its copies are still ended.
      ended = "failure";
      said = (e as Error).message;
    }
    return {
      state,
      dir: runDir(state, "web", id),
      final: () => clean(transport(ENV), cfg, state, handoff, end),
      ended,
      said,
    };
  };
}

const OK = "true";
const FAIL = "echo the agent gave up >&2; exit 3";

export const buildKind: Kind = (ok, end) =>
  viaJob("B1", "build", ok ? "echo new > new.txt" : FAIL, [["true"]], async (j) => {
    const [r] = await build(j);
    return [r.failed === undefined && r.result !== undefined, r];
  })(ok, end);

export const reviewKind: Kind = (ok, end) =>
  viaJob(
    "V1",
    "review",
    ok ? `printf '%s' '{"criteria":[{"id":"c1","outcome":"met"}]}' > "$HMU_RUN_VERDICT"` : FAIL,
    [["true"]],
    async (j) => [true, await reviewRun(j)],
  )(ok, end);

const QUESTIONS =
  '{"kind":"questions","questions":[{"text":"Which page?","options":["A","B"],"recommended":1}]}';

export const shapeKind: Kind = (ok, end) =>
  viaJob(
    "S1",
    "shape",
    ok ? `printf '%s' '${QUESTIONS}' > "$HMU_SHAPE_RESULT"` : FAIL,
    [],
    async (j) => [true, await shapeRun(j)],
  )(ok, end);

/** The candidate's checks of a Job, run `times` times (a format fix checks again): whether all passed. */
async function checked(job: Job, times = 1): Promise<[boolean, unknown]> {
  const g = transport(ENV);
  const m = await useStore(g, job.cfg, job.j.state, "web");
  await g.base(m, url, "main");
  const all: Record<string, unknown>[] = [];
  for (let i = 0; i < times; i++) all.push(...(await job.checks(g, m, base, head)));
  return [all.every((f) => f.exit === 0), all];
}

/** The candidate's checks: two that pass, or a first that fails (the second is skipped). */
export const checkKind: Kind = (ok, end) => {
  const checks = ok ? [["true"], ["true"]] : [["sh", "-c", "exit 4"], ["true"]];
  return viaJob("K1", "build", OK, checks, (job) => checked(job))(ok, end);
};

/**
 * The checks run twice in one Run, as a format fix runs them again: the second
 * pass gets copies of its own. Ended by failure, the first check also leaves a
 * `.git` at the root of its scope, which makes the scope itself a copy.
 */
export const recheckKind: Kind = (ok, end) => {
  const checks = ok ? [["true"]] : [["sh", "-c", "mkdir ../.git; exit 4"]];
  return viaJob("R1", "build", OK, checks, (job) => checked(job, 2))(ok, end);
};

/** A coordinator job taken from a fake server; the end command comes from the worker file. */
export const coordinateKind: Kind = async (ok, end) => {
  const state = fresh();
  const configDir = join(state, "config");
  mkdirSync(join(configDir, "worker"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(configDir, "worker", "routing.json"),
    JSON.stringify({ end_of_run: end.setting }),
  );
  const script = ok ? `echo "v2 it is." > "$HMU_COORDINATE_REPLY"` : FAIL;
  const [ends, r] = coordinator(state, configDir, script, end);
  await coordinatePass(r);
  // The job sent one end: the reply after success, the reason after failure.
  const [sent] = ends;
  let ended: Ran["ended"] = "neither";
  if (ends.length === 1 && typeof sent?.reply === "string") ended = "success";
  else if (ends.length === 1 && typeof sent?.failed === "string") ended = "failure";
  return { state, dir: runDir(state, "ask", "M1"), ended, said: JSON.stringify(ends) };
};

/**
 * A Runner whose fake server hands out coordinator job M1 and records each end
 * it is sent; with `refuse` it does not take an end (the reply stays).
 */
export function coordinator(
  state: string,
  configDir: string,
  script: string,
  end: EndCommandOptions,
  refuse = false,
): [Record<string, unknown>[], Runner] {
  const job = { link: "L", ask: "A", message: "M1", fence: 1, lease_ms: 600_000 };
  const ends: Record<string, unknown>[] = [];
  const call = async (_method: string, path: string, opts?: { body?: unknown }) => {
    if (path.endsWith("/end")) {
      ends.push((opts?.body ?? {}) as Record<string, unknown>);
      if (refuse) throw new Error("not now");
    }
    return path.endsWith("/claim")
      ? {
          job,
          question: { text: "Which API?", author: "planner", author_project: "other" },
          ticket: { name: "web#1", title: "API", text: "x", criteria: [] },
          request: { code: "web", title: "Site", text: "a site" },
          thread: [],
        }
      : {};
  };
  const r = {
    own: { client: { call } },
    project: "/v1/projects/p",
    say: (l: string) => end.log?.(l),
    cfg: cfgFor(["sh", "-c", `cat > /dev/null; ${script}`], []),
    env: { now: () => Date.now(), var: () => undefined, sleep: async () => {}, configDir },
    stop: { stopped: () => never, preserved: () => never, handingOver: () => never },
    state,
    addr: "shop/coordinator",
  } as unknown as Runner;
  return [ends, r];
}
