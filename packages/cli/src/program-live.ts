/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grammar of the long-running commands (crates/hmu/src/cli.rs and
// commands.rs): `hmu watch` for now.

import { type Command, InvalidArgumentError } from "commander";
import { load, parseAddress } from "./agentkey.ts";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import { serveMcp, stdinLines } from "./mcp.ts";
import type { Context } from "./program.ts";
import { watch } from "./watch.ts";

const count = (v: string) => {
  if (!/^[0-9]+$/.test(v)) throw new InvalidArgumentError("not a whole number");
  return Number(v);
};
const many = (v: string, all: string[] = []) => [...all, v];

/** The project of a watch: --project, else the enrolled agent's canonical id, else $HMU_PROJECT. */
function watchProject(env: Env, c: Context): string | undefined {
  if (c.project !== undefined) return c.project;
  if (c.as !== undefined) {
    const pa = parseAddress(c.as);
    try {
      return pa ? load(env.configDir, pa[0], pa[1])?.project_id : undefined;
    } catch {
      return undefined;
    }
  }
  return env.var("HMU_PROJECT");
}

/** Add the long-running commands to `root`. */
export function liveCommands(root: Command, env: Env, context: () => Context): void {
  root
    .command("watch")
    .description("follow events live: your wake notices (default), the project timeline, or chats")
    .option("--inbox", "wake notices and delivery updates (the default)")
    .option("--timeline", "every chat of the project you may read")
    .option("--chat <chat>", "one chat of the project (#ops, a DM id); repeatable", many)
    .option("--count <n>", "stop after this many events", count)
    .option("--fresh", "start from now, not from the saved position")
    .action(
      async (o: {
        inbox?: boolean;
        timeline?: boolean;
        chat?: string[];
        count?: number;
        fresh?: boolean;
      }) => {
        const c = context();
        const chats = o.chat ?? [];
        const p = watchProject(env, c);
        if ((o.timeline || chats.length > 0) && p === undefined) {
          throw fail(
            "client.no_project",
            "which project? Pass --project <name> or set HMU_PROJECT.",
          );
        }
        const project = p ?? "";
        await watch(env, c.json, {
          inbox: o.inbox === true,
          projects: o.timeline ? [project] : [],
          chats: chats.map((x) => `${project}/${x}`),
          ...(o.count === undefined ? {} : { count: o.count }),
          fresh: o.fresh === true,
          ...(c.as === undefined ? {} : { as: c.as }),
        });
      },
    );
}

/** Add `hmu mcp`. */
export function mcpCommand(root: Command, env: Env, context: () => Context): void {
  root
    .command("mcp")
    .description("serve hitmeup's tools to an MCP client on stdio, as the agent named with --as")
    .action(async () => {
      const c = context();
      if (c.as === undefined)
        throw fail("client.usage", "which agent? `hmu mcp --as project/agent`.");
      await serveMcp(env, c.as, env.input ? env.input() : stdinLines());
    });
}
