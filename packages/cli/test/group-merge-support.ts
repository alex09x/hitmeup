/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A stand for the group merge Run: a local origin whose base and group branch
// changed one file differently, the project's store (a clone of it, the
// working folder of the project), the role file that allows them, and a
// scripted agent program.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GroupMergeClaim, GroupMergeJob, work } from "@hitmeup/proto";
import { RunnerConfig, runnerConfigPath } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { groupMergeRun } from "../src/runner-group-merge.ts";
import { type InstallSlot, policyPath } from "../src/worker-install.ts";
import { bind, persist, saveMachine } from "../src/worker-state.ts";
import { agent, git } from "./runner-support.ts";

export const OWNER = { name: "Test Owner", email: "owner@example.org" };
export const BRANCH = "hmu/group/g1";
export const PROJECT = "shop";
export const never = new Promise<string>(() => {});

/** The stand; `checks` are the profile's (allowed by the role file). */
export function stand(checks: string[][] = [["test", "-f", "shared.txt"]]) {
  const dir = mkdtempSync(join(tmpdir(), "hmu-gmerge-"));
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const store = join(dir, "store");
  mkdirSync(seed);
  git(dir, ["init", "--quiet", "--bare", origin]);
  git(seed, ["init", "--quiet"]);
  const commit = (file: string, text: string) => {
    writeFileSync(join(seed, file), text);
    git(seed, ["add", "--all"]);
    git(seed, ["commit", "--quiet", "-m", `${file}=${text.trim()}`]);
  };
  commit("shared.txt", "0\n");
  commit("a.txt", "a\n");
  git(seed, ["push", "--quiet", origin, "HEAD:refs/heads/main"]);
  const start = git(seed, ["rev-parse", "HEAD"]);
  commit("shared.txt", "group\n");
  git(seed, ["push", "--quiet", origin, `HEAD:refs/heads/${BRANCH}`]);
  git(seed, ["checkout", "--quiet", "--detach", start]);
  commit("shared.txt", "base\n");
  git(seed, ["push", "--quiet", origin, "HEAD:refs/heads/main"]);
  git(dir, ["clone", "--quiet", origin, store]);
  const digest = work.profileDigest("web", 1, "web", checks, 60);
  const role = {
    agent_id: "A",
    repos: { web: { url: origin, base: "main", folder: store } },
    profiles: { web: { rev: 1, sha256: digest } },
    git_env: ["PATH", "HOME"],
  };
  const configDir = join(dir, "config");
  const file = runnerConfigPath(configDir, PROJECT, "A");
  mkdirSync(join(configDir, "runner", PROJECT), { recursive: true });
  writeFileSync(file, JSON.stringify(role));
  const job = GroupMergeJob.parse({
    project: PROJECT,
    group: "G1",
    branch: BRANCH,
    repo: "web",
    repo_url: origin,
    base: "main",
    paths: ["shared.txt"],
    attempt: 1,
    profile: { name: "web", checks, timeout_s: 60 },
    rules: { text: "Keep both sides.", keys: [] },
    run_limit_s: 120,
  });
  const claim: GroupMergeClaim = {
    claim: "01JMERGE00000000000000000A",
    fence: 3,
    lease_until: 0,
    job,
  };
  /** git on the origin, and on the store. */
  const o = (...a: string[]) => git(dir, ["--git-dir", origin, ...a]);
  const s = (...a: string[]) => git(store, a);
  return { dir, origin, store, configDir, job, claim, o, s, cfg: RunnerConfig.parse(role) };
}

export type Stand = ReturnType<typeof stand>;

/** An agent program with `body` as its script. */
export const program = (s: Stand, body: string) =>
  agent(s.dir, `agent-${Math.random().toString(36).slice(2)}`, body);

/** One merge Run of the stand's claim with the agent `body`. */
export async function mergeWith(s: Stand, body: string, cancel = never) {
  return groupMergeRun({
    claim: s.claim,
    cfg: s.cfg,
    state: join(s.dir, "state"),
    addr: "shop/builder",
    git: new Git(["PATH", "HOME"], OWNER),
    chosen: { argv: [program(s, body)], acp: false },
    cancel,
  });
}

/** Install a build slot (agent id `id`) of project shop on the stand's machine. */
export function install(
  s: ReturnType<typeof stand>,
  id: string,
  policy: Record<string, unknown> | undefined = {},
): InstallSlot {
  const digest = work.profileDigest("web", 1, "web", s.job.profile.checks, 60);
  const role = {
    role: "build" as const,
    recipe: "build",
    agent: "builder",
    agent_id: id,
    device_id: "D1",
    family: "f",
  };
  const slot: InstallSlot = {
    grant: {
      project: "shop",
      project_id: "P1",
      group: "G",
      repo: { name: "web", url: s.origin, base: "main" },
      profile: {
        name: "web",
        repo: "web",
        rev: 1,
        sha256: digest,
        checks: s.job.profile.checks,
        timeout_s: 60,
      },
      roles: [role],
    },
    role,
  };
  saveMachine(s.configDir, {
    server: "http://x",
    server_id: "S",
    worker_id: "W",
    name: "m",
    secret: "k",
    ca_file: null,
  });
  bind(s.configDir, {
    project: "shop",
    project_id: "P1",
    agent: "builder",
    agent_id: id,
    device_id: "D1",
  });
  persist(s.configDir, "installed.json", JSON.stringify([slot]));
  const file = policyPath(s.configDir, slot);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      agent_id: id,
      command: ["agent-program"],
      repos: { web: { url: s.origin, base: "main", folder: s.store } },
      profiles: { web: { rev: 1, sha256: digest } },
      git_env: ["PATH", "HOME"],
      state_dir: join(s.dir, "slot-state"),
      ...policy,
    }),
  );
  return slot;
}

/** The policy of a catalog build slot: no `command`, the agent is the catalog's. */
export const CATALOG = { command: undefined, prompt: "arg", timeout_s: 600 };
