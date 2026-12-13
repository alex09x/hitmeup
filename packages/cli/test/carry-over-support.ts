/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Saved work built by fixture: a real origin repository, a saved build Run
// folder (a checkout of a start commit with the earlier agent's files, its
// report and its resume record) moved to a salvage folder, and a build Job
// that takes carry-overs from it.

import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Job } from "../src/runner-job.ts";
import { type Salvaged, salvage } from "../src/salvage.ts";
import { writeResume } from "../src/saved-work.ts";

export const tmp = () => mkdtempSync(join(tmpdir(), "hmu-carry-"));
const never = new Promise<string>(() => {});

/** git in `dir`: what it printed. */
export function git(dir: string, args: string[]): string {
  const r = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t.invalid",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd: dir,
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    },
  );
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** A bare origin with one commit on `main`, and the seed it came from: [origin, seed]. */
export function origin(d: string): [string, string] {
  const seed = join(d, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, ["init", "--quiet"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  git(seed, ["add", "--all"]);
  git(seed, ["commit", "--quiet", "-m", "first"]);
  const url = join(d, "origin.git");
  git(d, ["clone", "--quiet", "--bare", "--", seed, url]);
  git(seed, ["remote", "add", "up", url]);
  return [url, seed];
}

/** Move `main` of the origin on by one commit (from `seed`); the new commit. */
export function moveBase(seed: string): string {
  writeFileSync(join(seed, "LATER.md"), "later\n");
  git(seed, ["add", "--all"]);
  git(seed, ["commit", "--quiet", "-m", "later"]);
  git(seed, ["push", "--quiet", "up", "main"]);
  return git(seed, ["rev-parse", "HEAD"]);
}

export const head = (url: string) => git(".", ["--git-dir", url, "rev-parse", "refs/heads/main"]);

export interface SavedOptions {
  /** The earlier agent's files in the checkout. */
  files: Record<string, string | Buffer>;
  /** Symbolic links it made in the checkout: name to target. */
  links?: Record<string, string>;
  /** It committed them. */
  commit?: boolean;
  /** Its report. */
  report?: string;
  subject?: string;
  runId?: string;
}

/** A saved build Run folder: a checkout of `main` of `url` with the earlier agent's work and its resume record. */
export async function savedRun(d: string, url: string, o: SavedOptions): Promise<string> {
  const folder = mkdtempSync(join(d, "saved-"));
  const tree = join(folder, "agent", "tree");
  mkdirSync(join(folder, "agent"), { recursive: true });
  git(d, ["clone", "--quiet", "--", url, tree]);
  const start = git(tree, ["rev-parse", "HEAD"]);
  for (const [name, text] of Object.entries(o.files)) writeFileSync(join(tree, name), text);
  for (const [name, target] of Object.entries(o.links ?? {})) symlinkSync(target, join(tree, name));
  if (o.commit) {
    git(tree, ["add", "--all"]);
    git(tree, ["commit", "--quiet", "-m", "earlier work"]);
  }
  if (o.report !== undefined) writeFileSync(join(folder, "agent", "report.md"), o.report);
  // Outside the manifest: only the saved folder itself has it.
  writeFileSync(join(folder, "agent", "marker"), "the saved folder\n");
  await writeResume(folder, {
    run_id: o.runId ?? "R-OLD",
    reason: "the worker was drained",
    purpose: "build",
    subject: o.subject ?? "T1",
    start_commit: start,
    tree: "agent/tree",
    report: "agent/report.md",
  });
  return folder;
}

/** Move saved folder `folder` into salvage folder `root` as the carry-over of Ticket `subject`. */
export async function carryOver(
  root: string,
  folder: string,
  start: string,
  subject = "T1",
): Promise<Salvaged> {
  return salvage(root, folder, {
    run_id: "R-OLD",
    purpose: "build",
    subject,
    start_commit: start,
    reason: "the worker was drained",
  });
}

/** A build Job of Run `id` of Ticket T1 whose agent runs `script` (the prompt on its stdin). */
export function buildJob(
  d: string,
  url: string,
  id: string,
  script: string,
  salvageDir: string,
  extra: Record<string, unknown> = {},
): Job {
  const digest = work.profileDigest("web", 1, "web", [], 60);
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: ["sh", "-c", script],
      prompt: "stdin",
      repos: { web: { url, base: "main" } },
      profiles: { web: { rev: 1, sha256: digest } },
      git_env: ["PATH", "HOME"],
    }),
    "A",
    true,
  );
  const handoff = {
    run: { id, purpose: "build", ref: `refs/heads/hmu/web-1/${id.toLowerCase()}`, fence: 3 },
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks: [], timeout_s: 60 },
    author: { name: "Test Owner", email: "owner@example.org" },
    ticket: { id: "T1", name: "web#1", title: "The page", text: "make a page", criteria: [] },
    request: { code: "web", title: "Site", text: "a site" },
    previous: null,
    ...extra,
  };
  return new Job({
    cfg,
    state: join(d, "state"),
    addr: "shop/builder",
    handoff,
    argv: cfg.command,
    managed: false,
    cancel: never,
    salvage: salvageDir,
  });
}
