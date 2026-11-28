/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The owner's execution policy for hosted runs (crates/hmu/src/host_config.rs):
// what runs, where, and within which budgets. It comes only from this file on
// the owner's machine; an incoming message never chooses the executable, its
// arguments, the directory or the environment.
//
// `<config>/host/<project>/<agent>.json`, naming the agent it is for by id:
// { "agent_id": "01J…", "command": ["claude", "-p", "--model", "haiku"],
//   "prompt": "arg", "cwd": "/work/repo", "timeout_s": 600,
//   "runs_per_hour": 20, "max_output_bytes": 65536 }

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Provider } from "@hitmeup/proto";
import { z } from "zod";
import { current, policyPath, stripObsolete } from "./worker-scope.ts";

const int = (min: number, max: number) => z.number().int().min(min).max(max);

export const HostConfig = z.strictObject({
  /** Optional display labels; the program arguments stay local. */
  provider: Provider.optional(),
  /** The agent this policy is for: a renamed or re-created agent never inherits it. */
  agent_id: z.string(),
  /** The program and its fixed arguments; a worker's role file has none. */
  command: z.array(z.string()).default(() => []),
  /** How the prompt reaches the command: as the last argument, or on stdin. */
  prompt: z.enum(["arg", "stdin"]).default("arg"),
  /** The working directory (must exist). */
  cwd: z.string(),
  /** Wall time of one run; it is killed after that. */
  timeout_s: int(1, 86_400).default(600),
  /** Runs per rolling hour; more wait. */
  runs_per_hour: int(1, 3600).default(20),
  /** Output one run may write (stdout and stderr each); more stops it. */
  max_output_bytes: int(1, 16 * 1024 * 1024).default(64 * 1024),
  /** Whether the agent's profile may show `cwd` (the owner's choice). */
  share_folder: z.boolean().default(false),
});
export type HostConfig = z.infer<typeof HostConfig>;

/** Where the policy of `project/agent` lives. */
export const hostConfigPath = (configDir: string, project: string, agent: string) =>
  policyPath(join(configDir, "host", project, `${agent}.json`));

/** Check policy text from `file` for the agent `agentId`; `command`: whether a program is needed. */
export function parseHostConfig(
  file: string,
  text: string,
  agentId: string,
  command: boolean,
): HostConfig {
  const bad = (why: string) => new Error(`${file}: ${why}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad((e as Error).message);
  }
  const parsed = HostConfig.safeParse(stripObsolete(raw));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "timeout_s" || issue?.path[0] === "runs_per_hour") {
      throw bad("timeout_s is 1..86400 and runs_per_hour 1..3600");
    }
    if (issue?.path[0] === "max_output_bytes") throw bad("max_output_bytes is 1..16 MiB");
    throw bad(issue?.message ?? "not a host policy");
  }
  const c = parsed.data;
  if (c.agent_id !== agentId) {
    throw bad(
      `it is for agent ${JSON.stringify(c.agent_id)}, not this one (${agentId}); set \`agent_id\` to this agent's id`,
    );
  }
  if (command && (c.command.length === 0 || c.command[0] === ""))
    throw bad("`command` names the program to run");
  let dir = false;
  try {
    dir = isAbsolute(c.cwd) && statSync(c.cwd).isDirectory();
  } catch {
    dir = false;
  }
  if (!dir) throw bad("`cwd` must be an existing absolute directory");
  return c;
}

/** Load and check the policy for agent `agentId`; in a worker the Run's agent is the catalog's: no command. */
export function loadHostConfig(file: string, agentId: string): HostConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(
      `no host policy at ${file} (${(e as Error).message}); the owner writes it, see \`hmu host --help\``,
    );
  }
  return parseHostConfig(file, text, agentId, current() === undefined);
}
