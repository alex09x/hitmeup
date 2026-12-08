/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine's workspace folders: where the owner keeps clones. A list of
// paths in the worker's local configuration (`workspaces.json`), default
// ~/Documents/workspace. Prepare of a GitHub link searches them, one level
// deep, for a clone of that repository (worker-intake-github.ts).

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import { persist, stateDir } from "./worker-state.ts";

const FILE = "workspaces.json";
export const DEFAULT_WORKSPACE = "~/Documents/workspace";

const Saved = z.object({ folders: z.array(z.string().min(1)).min(1) });

/** `~` and `~/x` made absolute; other absolute paths cleaned; else undefined. */
export function expandFolder(path: string, home = homedir()): string | undefined {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return isAbsolute(path) ? resolve(path) : undefined;
}

/** The folders as saved (or the default), with `~` kept as written. */
export function savedWorkspaces(config: string): string[] {
  const v = files.loadJson(stateDir(config), FILE);
  if (v === undefined) return [DEFAULT_WORKSPACE];
  return Saved.parse(v).folders;
}

/** The folders to search, made absolute, in order. */
export function workspaceFolders(config: string, home = homedir()): string[] {
  return savedWorkspaces(config).flatMap((f) => expandFolder(f, home) ?? []);
}

/** Save `folders` (absolute or `~/…`; no duplicates); throws why not. */
export function saveWorkspaces(config: string, folders: string[]): string[] {
  if (folders.length === 0) throw new Error("Give at least one workspace folder.");
  const kept: string[] = [];
  for (const f of folders) {
    if (expandFolder(f) === undefined)
      throw new Error(`Workspace folder ${f} must be an absolute path (or start with ~/).`);
    if (!kept.includes(f)) kept.push(f);
  }
  persist(config, FILE, JSON.stringify({ folders: kept }));
  return kept;
}
