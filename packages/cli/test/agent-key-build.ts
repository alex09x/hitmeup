/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A whole build Run of an agent on an API key (checkout, agent, commit and the
// profile's check), and what the agent, the check and a Git command of the
// Runner saw in their environment.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyAgent } from "../src/agent-key.ts";
import { build } from "../src/runner-build.ts";
import { Git } from "../src/runner-git.ts";
import { Job } from "../src/runner-job.ts";
import { reported, type stand } from "./agent-key-support.ts";
import { never } from "./detach-helpers.ts";
import { cfgFor, ENV, handoffOf, OWNER } from "./runner-end-kinds-support.ts";

const envOf = (text: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
};

/** Build Run B1 with agent `command` on key agent `k`; the variables of the agent, the check and Git. */
export async function buildWithKey(
  t: ReturnType<typeof stand>,
  k: KeyAgent,
  command: string[],
  agentDump: string,
) {
  const checkFile = join(t.dump, "check-env.txt");
  const checks = [["sh", "-c", `env > '${checkFile}'`]];
  const cfg = cfgFor(command, checks);
  const job = new Job({
    cfg,
    state: t.state,
    addr: "shop/agent",
    handoff: handoffOf("B1", "build", checks),
    argv: cfg.command,
    managed: false,
    cancel: never,
    key: k,
  });
  const [r] = await build(job);
  if (r.failed !== undefined) throw new Error(`the build failed: ${r.failed}`);
  const list = ["-c", "alias.envdump=!env", "envdump"];
  const git = Git.said(await new Git(ENV, OWNER).run(t.base, undefined, list), list);
  return {
    agent: reported(t.dump, agentDump),
    check: envOf(readFileSync(checkFile, "utf8")),
    git: envOf(git),
  };
}
