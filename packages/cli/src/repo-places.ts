/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where this machine may hold a project's repository for `hmu ticket diff` and
// the MCP tool `ticket_diff`: the paths given, the stores of the repositories
// in the project's Runner configs (the rule of runner-store.ts), then the
// folder the command runs in.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRunnerConfig, type RunnerConfig } from "./runner-config.ts";
import { gitDirOf, localPath } from "./runner-store.ts";

/** The Runner configs of `project` on this machine; unreadable ones are left out. */
export function configsOf(configDir: string, project: string): RunnerConfig[] {
  const root = join(configDir, "runner", project);
  let names: string[];
  try {
    names = readdirSync(root).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: RunnerConfig[] = [];
  for (const n of names.sort()) {
    const file = join(root, n);
    try {
      const text = readFileSync(file, "utf8");
      const id = (JSON.parse(text) as { agent_id?: unknown }).agent_id;
      if (typeof id === "string") out.push(parseRunnerConfig(file, text, id, false));
    } catch {
      // Not a readable Runner config: not a place.
    }
  }
  return out;
}

/** The git directory of every repository of `project` that the Runner configs here bind to a store. */
export function runnerStores(configDir: string, project: string): string[] {
  const out: string[] = [];
  for (const cfg of configsOf(configDir, project)) {
    for (const b of Object.values(cfg.repos)) {
      const place = b.folder ?? localPath(b.url);
      if (place === undefined) continue;
      try {
        const dir = gitDirOf(place);
        if (dir !== undefined) out.push(dir);
      } catch {
        // Not readable as a repository: not a place.
      }
    }
  }
  return out;
}

/** The given paths, then the Runner configs' stores, then the folder the command runs in; each once. */
export function repoPlaces(
  given: string[],
  configDir: string,
  project: string,
  cwd: string | null = process.cwd(),
): string[] {
  const all = [...given, ...runnerStores(configDir, project)];
  if (cwd !== null) all.push(cwd);
  return [...new Set(all)];
}
