/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The policy of a Runner on this machine (crates/hmu/src/runner_config.rs):
// what runs here and what its owner allowed. It comes only from this file on
// the owner's machine: a Ticket, a message, a spec or the server never
// chooses the program, its arguments, a repository address or a check command.
//
// `<config>/runner/<project>/<agent>.json`:
// { "agent_id": "01J…", "command": ["claude", "-p"], "prompt": "arg",
//   "timeout_s": 1800,
//   "repos": { "web": { "url": "git@host:web.git", "base": "main" } },
//   "profiles": { "web": { "rev": 3, "sha256": "…" } },
//   "format_fix": { "web": ["bunx", "biome", "check", "--write", "."] } }
//
// `repos` and `profiles` are the allow list; `hmu runner trust` writes them
// after it showed what they are.

import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { files } from "@hitmeup/client";
import { Provider } from "@hitmeup/proto";
import { z } from "zod";
import { lock } from "./lock.ts";
import { RulesCommand } from "./runner-rules-source.ts";
import { current, stripObsolete } from "./worker-scope.ts";

export const RepoAllow = z.strictObject({
  url: z.string(),
  base: z.string(),
  // A GitHub project: the link, and the working folder that is the project's repository.
  github: z.string().optional(),
  folder: z.string().optional(),
});
export type RepoAllow = z.infer<typeof RepoAllow>;
export const ProfileAllow = z.strictObject({ rev: z.number().int(), sha256: z.string() });
export type ProfileAllow = z.infer<typeof ProfileAllow>;

/** A program and its fixed arguments; an empty program name is not a program. */
export const FormatFix = z
  .array(z.string())
  .min(1)
  .refine((argv) => argv[0] !== "", "program must not be empty");

export const RunnerConfig = z.strictObject({
  /** Optional display labels reported to the project by this machine. */
  provider: Provider.optional(),
  /** The agent this policy is for, by id. */
  agent_id: z.string(),
  /** The agent program and its fixed arguments; a worker's role file has none. */
  command: z.array(z.string()).default(() => []),
  prompt: z.enum(["arg", "stdin"]).default("arg"),
  /** Plain output, or ACP v1 on its standard streams. */
  protocol: z.enum(["plain", "acp"]).default("plain"),
  /** For an ACP agent: the owner's object, passed unchanged as `_meta` of `session/new`. */
  session_meta: z.record(z.string(), z.unknown()).optional(),
  /** For an ACP agent: session options by category, set before the prompt. */
  session_options: z.record(z.string(), z.string()).default(() => ({})),
  /** Environment variables passed to the trusted Git transport only. */
  git_env: z.array(z.string()).default(() => []),
  /** Owner-selected review argv; BASE and HEAD are replaced with commit IDs. */
  review: z
    .strictObject({
      argv: z
        .array(z.string())
        .min(1)
        .refine((argv) => argv[0] !== "", "program must not be empty"),
      timeout_s: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * A local cap on the wall time of the agent's run (s): the run takes the
   * project's effective limit for its role, never more than this. Without it
   * the project's setting alone decides.
   */
  timeout_s: z.number().int().optional(),
  /** Output the agent or one check may write; more stops it. */
  max_output_bytes: z
    .number()
    .int()
    .min(1)
    .default(1024 * 1024),
  /** The program and fixed arguments that fetch a knowledge-base entry; the key is added last. */
  rules_command: RulesCommand.optional(),
  /** Where mirrors, worktrees and kept results live. */
  state_dir: z.string().optional(),
  repos: z.record(z.string(), RepoAllow).default(() => ({})),
  profiles: z.record(z.string(), ProfileAllow).default(() => ({})),
  /**
   * Per profile name, the argv that fixes formatting in a clean copy of a candidate whose checks
   * failed (runner-fmt-fix.ts). It is read only from this file; the profile never carries it.
   */
  format_fix: z.record(z.string(), FormatFix).default(() => ({})),
});
export type RunnerConfig = z.infer<typeof RunnerConfig>;

/** Where the policy of `project/agent` lives. */
export const runnerConfigPath = (configDir: string, project: string, agent: string) =>
  join(configDir, "runner", project, `${agent}.json`);

/** Where the Runner of `project/agent` keeps its state when the policy names no other place. */
export const runnerStateDir = (configDir: string, project: string, agent: string) =>
  join(configDir, "runner-state", project, agent);

/** Check policy `text` (from `file`) for agent `agentId`; `command`: whether a program is needed. */
export function parseRunnerConfig(
  file: string,
  text: string,
  agentId: string,
  command: boolean,
): RunnerConfig {
  const bad = (why: string) => new Error(`${file}: ${why}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad((e as Error).message);
  }
  const parsed = RunnerConfig.safeParse(stripObsolete(raw));
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw bad(`${i?.path.join(".") || "the policy"}: ${i?.message}`);
  }
  const c = parsed.data;
  if (c.agent_id !== agentId) {
    throw bad(
      `it is for agent ${JSON.stringify(c.agent_id)}, not this one (${agentId}); set \`agent_id\` to this agent's id`,
    );
  }
  if (command && (c.command.length === 0 || c.command[0] === ""))
    throw bad("`command` names the agent program to run");
  if (c.timeout_s !== undefined && c.timeout_s <= 0) throw bad("`timeout_s` is more than 0");
  if (c.state_dir !== undefined && !isAbsolute(c.state_dir))
    throw bad("`state_dir` must be an absolute path");
  if (c.git_env.some((k) => k.startsWith("GIT_CONFIG")))
    throw bad("`git_env` cannot override Git's configuration");
  return c;
}

/**
 * The launch configuration of an installed catalog build slot: its policy never has a
 * `command` (the agent program is the catalog's), in or outside a worker role scope.
 */
export function loadSlotConfig(file: string, agentId: string): RunnerConfig {
  return parseRunnerConfig(file, readPolicy(file, agentId), agentId, false);
}

/** Load and check the policy for agent `agentId`; in a worker no command is read. */
export function loadRunnerConfig(file: string, agentId: string): RunnerConfig {
  return parseRunnerConfig(file, readPolicy(file, agentId), agentId, current() === undefined);
}

/** The text of the policy file; a missing file gives the owner's instructions. */
function readPolicy(file: string, agentId: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(
      `no runner policy at ${file} (${(e as Error).message}). The owner of this machine writes it, for example: ` +
        `{"agent_id": "${agentId}", "command": ["<agent program>", "<its arguments>"]}. ` +
        "Then allow what it may work on: `hmu --as <project>/<agent> runner trust repo NAME` and `… runner trust profile NAME`.",
    );
  }
}

export type Grant = { repo: RepoAllow } | { profile: ProfileAllow };

/** Merge one approval under a lock, so a concurrent approval is kept. */
export async function allow(
  file: string,
  agentId: string,
  name: string,
  grant: Grant,
): Promise<void> {
  using _ = await lock(file.replace(/\.json$/, ".lock"));
  const c = loadRunnerConfig(file, agentId);
  if ("repo" in grant) c.repos[name] = grant.repo;
  else c.profiles[name] = grant.profile;
  const out: Record<string, unknown> = { ...c };
  // As the Rust policy writes it: empty and missing fields are left out.
  if (c.command.length === 0) delete out.command;
  if (c.protocol === "plain") delete out.protocol;
  if (Object.keys(c.session_options).length === 0) delete out.session_options;
  if (Object.keys(c.format_fix).length === 0) delete out.format_fix;
  files.save(dirname(file), basename(file), JSON.stringify(out, null, 2));
}
