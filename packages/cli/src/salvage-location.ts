/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { files } from "@hitmeup/client";
import type { Env } from "./env.ts";
import { expand, FLOOR_GB, loadRouting } from "./route-config.ts";
import { persist, stateDir } from "./worker-state.ts";

export const GiB = 1024 ** 3;
export const HOUR = 60 * 60 * 1000;
export const legacySalvageRoot = (config: string) => join(stateDir(config), "salvage");

export function salvageSettings(env: Pick<Env, "configDir" | "var">) {
  const route = loadRouting(env.configDir);
  const path = route?.worktrees === undefined ? undefined : expand(route.worktrees, env.var);
  return {
    worktrees: path && isAbsolute(path) ? resolve(path) : undefined,
    retryMs: (route?.salvage_retry_minutes ?? 5) * 60_000,
    attempts: route?.salvage_max_attempts ?? 5,
    ageMs: (route?.salvage_keep_days ?? 30) * 24 * HOUR,
    maxBytes: (route?.salvage_max_gib ?? 10) * GiB,
    floor: (route?.free_space_floor_gb ?? FLOOR_GB) * GiB,
    warn: route?.salvage_warn_entries ?? 3,
  };
}

const mountRoot = (path: string, dev: number): string => {
  let mount = path;
  while (dirname(mount) !== mount && statSync(dirname(mount)).dev === dev) {
    mount = dirname(mount);
  }
  return mount;
};

/** Validate before touching the sibling directory, including when only the bare mount point remains. */
export function destination(
  env: Pick<Env, "configDir" | "var">,
  worktrees: string | undefined,
  remember = false,
): { root: string; dev: number } {
  if (worktrees === undefined) throw new Error("configure an absolute worktrees directory");
  try {
    const parent = realpathSync(dirname(worktrees));
    const path = realpathSync(worktrees);
    const info = statSync(path);
    const dev = info.dev;
    if (!info.isDirectory() || dirname(path) !== parent || statSync(parent).dev !== dev)
      throw new Error("worktrees and its sibling must be directories on the same volume");
    accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
    accessSync(parent, constants.X_OK);
    const mount = mountRoot(path, dev);
    const filename = "salvage-volume.json";
    const known = files.loadJson(stateDir(env.configDir), filename) as
      | { worktrees: string; mount: string }
      | undefined;
    if (
      (known?.worktrees === worktrees && known.mount !== mount) ||
      ((mount === "/" || (process.platform === "darwin" && mount === "/Volumes")) &&
        ["/Volumes/", "/mnt/", "/media/", "/run/media/"].some((dir) => worktrees.startsWith(dir)))
    )
      throw new Error("its expected volume is not mounted");
    const root = join(parent, "salvage");
    const target = lstatSync(root, { throwIfNoEntry: false });
    const state = stateDir(env.configDir);
    const legacy = lstatSync(state, { throwIfNoEntry: false })
      ? join(realpathSync(state), "salvage")
      : legacySalvageRoot(env.configDir);
    if (
      root === path ||
      root === legacy ||
      (target && (!target.isDirectory() || target.dev !== dev))
    )
      throw new Error(`the sibling ${root} is not a directory on the worktrees volume`);
    if (remember) {
      accessSync(target ? root : parent, constants.W_OK | constants.X_OK);
      if (known?.worktrees !== worktrees || known.mount !== mount)
        persist(env.configDir, filename, JSON.stringify({ worktrees, mount }));
    }
    return { root, dev };
  } catch (e) {
    throw new Error(`worktrees ${worktrees} is unavailable: ${(e as Error).message}`);
  }
}

export function salvageRoots(env: Pick<Env, "configDir" | "var">): string[] {
  const legacy = legacySalvageRoot(env.configDir);
  try {
    return [destination(env, salvageSettings(env).worktrees).root, legacy];
  } catch {
    return [legacy];
  }
}
