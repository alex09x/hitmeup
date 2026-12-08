/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker workspace [set FOLDER…]`: see and change the machine's
// workspace folders (worker-workspaces.ts).

import type { Command } from "commander";
import type { Env } from "./env.ts";
import { local } from "./worker-auth.ts";
import { savedWorkspaces, saveWorkspaces } from "./worker-workspaces.ts";

const wrapped = <T>(f: () => T): T => {
  try {
    return f();
  } catch (e) {
    throw local((e as Error).message);
  }
};

export function workerWorkspaceCommands(worker: Command, env: Env): void {
  const ws = worker
    .command("workspace")
    .description("the folders Prepare searches for clones of a GitHub repository (one level deep)")
    .action(() => {
      for (const f of wrapped(() => savedWorkspaces(env.configDir))) env.out(`${f}\n`);
    });
  ws.command("set <folders...>")
    .description(
      "replace the list (absolute paths, or starting with ~/); the first is where new clones go",
    )
    .action((folders: string[]) => {
      for (const f of wrapped(() => saveWorkspaces(env.configDir, folders))) env.out(`${f}\n`);
    });
}
