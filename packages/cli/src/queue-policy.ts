/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue's policy on this machine (crates/hmu/src/queue_policy.rs): the
// one repository and base it lands on, and the check profiles allowed.
// `<config>/queue/<project>/<agent>.json`.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { KYB_COMMAND, ProfileAllow, type RunnerConfig } from "./runner-config.ts";
import { stripObsolete } from "./worker-scope.ts";

export const QueuePolicy = z.strictObject({
  agent_id: z.string(),
  repo: z.string(),
  url: z.string(),
  base: z.string(),
  // A GitHub project: the link, and the working folder that is the project's repository.
  github: z.string().optional(),
  folder: z.string().optional(),
  profiles: z.record(z.string(), ProfileAllow),
  git_env: z.array(z.string()).default(() => []),
  /** The program and fixed arguments that fetch a KYB entry of the rules; the key is added last. */
  kyb_command: z
    .array(z.string())
    .min(1)
    .refine((argv) => argv[0] !== "", "program must not be empty")
    .optional(),
});
export type QueuePolicy = z.infer<typeof QueuePolicy>;

export const queuePolicyPath = (config: string, project: string, agent: string) =>
  join(config, "queue", project, `${agent}.json`);

/** Validate the Queue policy `text` read from `file`. */
export function parseQueuePolicy(file: string, text: string, agentId: string): QueuePolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  const r = QueuePolicy.safeParse(stripObsolete(raw));
  if (!r.success) throw new Error(`${file}: ${r.error.issues[0]?.message}`);
  const p = r.data;
  if (p.agent_id !== agentId || p.repo === "" || p.url === "" || p.base === "") {
    throw new Error("The Queue policy must name this agent, repository, URL and base.");
  }
  if (p.git_env.some((k) => k.startsWith("GIT_CONFIG")))
    throw new Error("The Queue policy cannot override Git configuration.");
  return p;
}

export function readQueuePolicy(file: string, agentId: string): QueuePolicy {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  return parseQueuePolicy(file, text, agentId);
}

/** The policy as a Runner's, for the checks the Queue runs again. */
export const forChecks = (p: QueuePolicy): RunnerConfig => ({
  agent_id: p.agent_id,
  command: [],
  prompt: "arg",
  protocol: "plain",
  session_options: {},
  git_env: p.git_env,
  kyb_command: [...(p.kyb_command ?? KYB_COMMAND)],
  timeout_s: 0,
  max_output_bytes: 1024 * 1024,
  repos: {
    [p.repo]: {
      url: p.url,
      base: p.base,
      ...(p.github !== undefined ? { github: p.github } : {}),
      ...(p.folder !== undefined ? { folder: p.folder } : {}),
    },
  },
  profiles: p.profiles,
});
