/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Prepare of a GitHub link (worker-intake.ts): the clone of that repository
// on this machine (searched in the workspace folders, one level deep, by the
// GitHub repository its `origin` names, https or ssh, any case), a folder to
// clone into when there is none, and the landing mode the base branch's
// rules suggest. Nothing is written: not the owner's folders, not the
// proposed one.

import { existsSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { IntakeAnswer } from "@hitmeup/proto";
import { type GitHubRepo, parseGitHubRepo } from "@hitmeup/proto";
import { type Github, github } from "./github.ts";
import { git, nameOfSource } from "./worker-intake-git.ts";
import { DEFAULT_WORKSPACE, expandFolder } from "./worker-workspaces.ts";

/** The GitHub repository an `origin` address names: https, `git@github.com:o/n` or `ssh://git@github.com/o/n`. */
export function originRepo(address: string): GitHubRepo | undefined {
  const a = address.trim();
  const scp = /^[\w.-]+@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(a);
  const ssh = /^ssh:\/\/(?:[\w.-]+@)?github\.com(?::22)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(a);
  const m = scp ?? ssh;
  if (m) return parseGitHubRepo(`https://github.com/${m[1]}/${m[2]}`);
  return parseGitHubRepo(a);
}

export type Clones = {
  /** The folder answered: the main clone, or the only match. */
  folder: string | null;
  /** The other matches, so the owner can choose one. */
  others: string[];
};

/** A folder's own `.git` is a directory in a main clone and a file in a linked worktree. */
const isMain = (dir: string) => {
  try {
    return statSync(join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
};

/** The clones of `repo` one level below each of `folders`, in order; which of them to answer. */
export async function findClones(
  folders: string[],
  repo: GitHubRepo,
  signal?: AbortSignal,
): Promise<Clones> {
  const matches: string[] = [];
  for (const root of folders) {
    let names: string[];
    try {
      names = (await readdir(root, { withFileTypes: true }))
        .filter((e) => e.isDirectory() || e.isSymbolicLink())
        .map((e) => e.name)
        .sort();
    } catch {
      continue;
    }
    for (const n of names) {
      const dir = join(root, n);
      if (!existsSync(join(dir, ".git")) || matches.includes(dir)) continue;
      const o = await git(["-C", dir, "remote", "get-url", "origin"], undefined, signal);
      if (!("out" in o)) continue;
      if (originRepo(o.out)?.link === repo.link) matches.push(dir);
    }
  }
  const mains = matches.filter(isMain);
  const only = matches.length === 1 ? mains[0] : undefined;
  const named = mains.find((d) => basename(d).toLowerCase() === repo.name);
  const folder = only ?? named ?? null;
  return { folder, others: matches.filter((d) => d !== folder) };
}

export type Landing = NonNullable<IntakeAnswer["landing"]>;

/** The landing mode the base branch's rules suggest, with a short reason; or why they could not be read (thrown). */
export async function suggestLanding(gh: Github, base: string, checks = 3): Promise<Landing> {
  const r = await gh.branchRules(base);
  if (r.requiredChecks.length > 0) {
    const shown = r.requiredChecks.slice(0, checks).join(", ");
    const more = r.requiredChecks.length > checks ? ", …" : "";
    return {
      mode: "pr_green",
      reason: `${base} requires status checks (${shown}${more}): open a PR and land when they are green.`,
    };
  }
  if (r.requiredPullRequest)
    return {
      mode: "pr_person",
      reason: `${base} requires a pull request and has no required checks: a person merges it.`,
    };
  return { mode: "direct", reason: `${base} has no rules: push straight to it.` };
}

export type GithubOptions = { apiBase?: string; gh?: string; cloneUrl?: (r: GitHubRepo) => string };

/**
 * Where a GitHub link's repository is read from, and the folder fields of the answer: the clone
 * found (read through a temporary clone of it, as a path is), else the address itself (a
 * temporary shallow clone); with no clone, the folder proposed under the first workspace folder.
 */
export async function githubPlace(
  source: string,
  repo: GitHubRepo,
  opts: GithubOptions & { folders?: string[] | undefined },
  signal?: AbortSignal,
): Promise<{ read: string; fields: Partial<IntakeAnswer> }> {
  const folders = opts.folders?.length ? opts.folders : [expandFolder(DEFAULT_WORKSPACE) as string];
  const found = await findClones(folders, repo, signal);
  const address = opts.cloneUrl?.(repo) ?? source;
  if (found.folder !== null)
    return {
      read: found.folder,
      fields: { folder: found.folder, clone: "existing", others: found.others },
    };
  if (found.others.length > 0)
    return {
      read: address,
      fields: {
        folder: null,
        clone: null,
        others: found.others,
        note: "None of the clones found is the main clone (a folder named like the repository, not a worktree): choose one.",
      },
    };
  const proposed = join(folders[0] as string, nameOfSource(source));
  return {
    read: address,
    fields: {
      folder: proposed,
      clone: "will_clone",
      others: [],
      note: existsSync(proposed)
        ? `${proposed} exists already and is not a clone of this repository: choose another folder.`
        : null,
    },
  };
}

export const githubFor = (r: GitHubRepo, o: GithubOptions): Github =>
  github({
    repo: `${r.owner}/${r.name}`,
    ...(o.apiBase !== undefined ? { apiBase: o.apiBase } : {}),
    ...(o.gh !== undefined ? { gh: o.gh } : {}),
  });
