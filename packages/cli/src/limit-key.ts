/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The one rule for where the weekly limits of a catalog agent are kept: by
// the agent that ran, not by the role's recipe. Writer and readers (the
// chooser, the report, the threshold) all take the key from here.

import type { Agent } from "@hitmeup/proto";
import { toolOf } from "./run-activity.ts";

/** The storage key of an agent's week and the parser that reads it (none: no week is stored). */
export interface LimitKey {
  key: string;
  parser: "claude" | "codex" | undefined;
}

/**
 * The key: the program's known tool (claude, codex), else the family when it
 * says claude or codex, else the agent's name. The parser is that tool, or
 * none when the agent is neither.
 */
export function limitKey(
  a: Pick<Agent, "name" | "family" | "command"> & { api_key?: Agent["api_key"] },
): LimitKey {
  // An agent on an API key has its own key and no weekly parser: never the shared claude or codex week.
  if (a.api_key !== undefined) return { key: a.name, parser: undefined };
  const program = limitOfProgram([a.command.program]);
  if (program !== undefined) return program;
  const family = a.family.toLowerCase();
  if (family === "claude" || family === "codex") return { key: family, parser: family };
  return { key: a.name, parser: undefined };
}

/** The key of a program that is a known tool (claude, codex); none for any other. */
export function limitOfProgram(argv: string[]): LimitKey | undefined {
  const tool = toolOf(argv);
  return tool === undefined ? undefined : { key: tool, parser: tool };
}

/** The key of a Claude week seen in a command no rule names (the Claude events speak for themselves). */
export const CLAUDE_LIMIT: LimitKey = { key: "claude", parser: "claude" };
