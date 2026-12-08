/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A team bound to a GitHub link with a working folder (no Rust counterpart):
// when the machine adopts it, the folder is the project's repository. A folder
// that is not there is cloned from GitHub with this machine's own git
// credentials; one that is there must be a git repository whose `origin` is
// the same GitHub repository, and is not touched at all (no fetch, no
// checkout, nothing written). Anything else refuses the binding with a reason
// the owner reads on the server (worker-lanes-util.ts, the machine's report).
// A binding with a plain address or path, or with a link and no folder, has
// nothing to bind here. No token is read or written: git's own setup serves.

import { realpathSync, statSync } from "node:fs";
import { parseGitHubRepo } from "@hitmeup/proto";
import { CLONE_MS, git, scrub } from "./worker-intake-git.ts";
import { originRepo } from "./worker-intake-github.ts";
import { expandFolder } from "./worker-workspaces.ts";

/** The binding fields of a grant's repository, as the server sends them. */
export type RepoLinkFields = {
  github?: string | null | undefined;
  folder?: string | null | undefined;
};

/** Why a team's folder cannot be the project's repository; its text is shown to the owner. */
export class BindingRefused extends Error {
  constructor(
    readonly folder: string,
    reason: string,
  ) {
    super(reason);
    this.name = "BindingRefused";
  }
}

/**
 * The link a binding records in the runner and Queue configuration: the GitHub
 * link, and the folder made absolute when there is one. A folder with no link
 * means nothing.
 */
export function linkOf(r: RepoLinkFields): { github?: string; folder?: string } {
  if (r.github === undefined || r.github === null || r.github === "") return {};
  if (r.folder === undefined || r.folder === null || r.folder === "") return { github: r.github };
  const folder = expandFolder(r.folder);
  if (folder === undefined)
    throw new BindingRefused(
      r.folder,
      `The folder ${r.folder} is not an absolute path (or one starting with ~/).`,
    );
  return { github: r.github, folder };
}

const kind = (path: string): "none" | "dir" | "other" => {
  try {
    return statSync(path).isDirectory() ? "dir" : "other";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "none";
    throw e;
  }
};

/** The one line the owner reads: no control characters, at most 300 characters. */
export const oneLine = (s: string) =>
  [
    ...s
      .replace(/\p{Cc}+/gu, " ")
      .replace(/ +/g, " ")
      .trim(),
  ]
    .slice(0, 300)
    .join("");

/** An existing `folder` is a git repository (its own, with a work tree) whose origin is `link`. */
async function verify(folder: string, link: string, signal?: AbortSignal): Promise<void> {
  const top = await git(["-C", folder, "rev-parse", "--show-toplevel"], undefined, signal);
  if (!("out" in top))
    throw new BindingRefused(
      folder,
      `The folder ${folder} exists and is not a git repository with a working tree. Choose another folder, or remove this one so that ${link} is cloned into it.`,
    );
  if (realpathSync(top.out) !== realpathSync(folder))
    throw new BindingRefused(
      folder,
      `The folder ${folder} is inside another git repository (${top.out}), not a repository of its own. Choose another folder.`,
    );
  const origin = await git(["-C", folder, "remote", "get-url", "origin"], undefined, signal);
  if (!("out" in origin) || origin.out === "")
    throw new BindingRefused(
      folder,
      `The git repository in ${folder} has no origin, so it cannot be the clone of ${link}.`,
    );
  if (originRepo(origin.out)?.link !== link)
    throw new BindingRefused(
      folder,
      `The git repository in ${folder} has the origin ${scrub(origin.out)}, not ${link}. Choose another folder.`,
    );
}

/**
 * Make the binding's folder the project's repository: clone it when missing,
 * else check it. Returns nothing; a refusal is thrown as `BindingRefused`.
 */
export async function bindFolder(r: RepoLinkFields, signal?: AbortSignal): Promise<void> {
  const { github, folder } = linkOf(r);
  if (github === undefined || folder === undefined) return;
  const repo = parseGitHubRepo(github);
  if (repo === undefined)
    throw new BindingRefused(folder, `${github} is not a GitHub repository link.`);
  switch (kind(folder)) {
    case "other":
      throw new BindingRefused(
        folder,
        `${folder} exists and is not a folder. Choose another folder.`,
      );
    case "dir":
      return verify(folder, repo.link, signal);
    case "none": {
      // Git makes the folder and its parents, and removes what it made when it fails.
      const done = await git(["clone", "--", repo.link, folder], CLONE_MS, signal);
      if (!("out" in done))
        throw new BindingRefused(
          folder,
          `Cloning ${repo.link} into ${folder} failed: ${done.why}. This machine's git needs access to the repository (its own credentials).`,
        );
    }
  }
}
