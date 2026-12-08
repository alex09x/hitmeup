/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The git store of a project on this machine (no Rust counterpart). A Runner
// keeps no hidden copy of a repository: the store is the repository the owner
// already has.
// - A project with a working folder (a GitHub link or any remote address the
//   machine cloned) uses that folder's own repository.
// - A project bound to a local path uses that repository directly, a bare one
//   included.
// Candidates, their `hmu/...` refs and the Queue's staging refs are written
// into the store and go nowhere else. The copies earlier Runners kept (the
// bare mirror in a role's state, the clone under the `worktrees` folder) are
// no longer used: what they still hold of kept Runs is taken into the store,
// and they are removed.

import { existsSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { RunnerConfig } from "./runner-config.ts";
import type { Git } from "./runner-git.ts";
import { laneBase, laneRoot } from "./worker-lanes.ts";

const kind = (path: string): "dir" | "file" | "none" => {
  try {
    return statSync(path).isDirectory() ? "dir" : "file";
  } catch {
    return "none";
  }
};

/** The path a local repository address names: an absolute path or a `file://` URL; undefined for a remote address. */
export function localPath(address: string): string | undefined {
  if (address.startsWith("file://")) {
    try {
      const p = decodeURIComponent(address.slice("file://".length));
      return isAbsolute(p) ? p : undefined;
    } catch {
      return undefined;
    }
  }
  return isAbsolute(address) ? address : undefined;
}

/**
 * The git directory of the repository at `path`: the path itself when it is
 * one (a bare repository), else the `.git` of a work tree. A linked work tree
 * has the directory it shares refs and objects with.
 */
export function gitDirOf(path: string): string | undefined {
  const dot = join(path, ".git");
  let dir: string | undefined;
  if (kind(dot) === "dir") dir = dot;
  else if (kind(dot) === "file") {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, "utf8"));
    if (m?.[1] !== undefined) dir = resolve(path, m[1]);
  } else if (kind(join(path, "HEAD")) === "file" && kind(join(path, "objects")) === "dir") {
    dir = path;
  }
  if (dir === undefined) return undefined;
  const common = join(dir, "commondir");
  if (kind(common) === "file") dir = resolve(dir, readFileSync(common, "utf8").trim());
  return dir;
}

/** Why a project has no store here, as the owner reads it. */
const noStore = (name: string, why: string) => new Error(`the repository ${name}: ${why}`);

/**
 * The git directory the Runner of `cfg` uses as the store of repository
 * `name`: its working folder, else its local path.
 */
export function storeOf(cfg: Pick<RunnerConfig, "repos">, name: string): string {
  const b = cfg.repos[name];
  if (b === undefined) throw noStore(name, "this machine's owner has not allowed it");
  const place = b.folder ?? localPath(b.url);
  if (place === undefined)
    throw noStore(
      name,
      `it has no working folder on this machine (${b.url} is a remote address); the worker clones it into one when it binds the project`,
    );
  const dir = gitDirOf(place);
  if (dir === undefined)
    throw noStore(name, `${place} is not a git repository, so it cannot be the project's store`);
  return dir;
}

/** Whether `address` names the repository whose git directory is `store`. */
export function isStore(store: string, address: string): boolean {
  const p = localPath(address);
  if (p === undefined) return false;
  const dir = gitDirOf(p);
  if (dir === undefined) return false;
  try {
    return realpathSync(dir) === realpathSync(store);
  } catch {
    return false;
  }
}

/** Where earlier Runners kept a hidden copy of repository `name`. */
export function legacyMirrors(state: string, name: string): string[] {
  const out = [join(laneBase(state), "repos", `${name}.git`)];
  const root = laneRoot();
  if (root !== undefined) out.push(join(root, name, "clone"));
  return out;
}

/**
 * The store of repository `name` for work now: the leftover mirrors are
 * emptied into it (what they hold of kept Runs) and removed. A mirror that
 * could not be read is kept for the next time.
 */
export async function useStore(
  git: Git,
  cfg: Pick<RunnerConfig, "repos">,
  state: string,
  name: string,
): Promise<string> {
  const store = storeOf(cfg, name);
  for (const old of legacyMirrors(state, name)) {
    const inside = resolve(store).startsWith(`${resolve(old)}/`);
    if (!existsSync(old) || resolve(old) === resolve(store) || inside) continue;
    if (kind(join(old, "HEAD")) === "file") {
      try {
        await git.adopt(store, old);
      } catch {
        continue;
      }
    }
    try {
      rmSync(old, { recursive: true, force: true });
    } catch {
      // Taken again next time.
    }
  }
  // The folder that held them goes with the last one (not while another is in it).
  try {
    rmdirSync(join(laneBase(state), "repos"));
  } catch {
    // Not there, or not empty.
  }
  return store;
}
