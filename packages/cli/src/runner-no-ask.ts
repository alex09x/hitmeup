/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent's own question tool, withheld from a shape Run that may not ask:
// when the hand-off says `shape.may_ask` is false, the command of the Run gets
// the program's switch that turns the tool off (Claude Code: its AskUserQuestion
// tool, through `--disallowedTools`). Any other Run, a missing or true flag, and
// a program with no such switch leave the command as it is.

import { at } from "./json.ts";
import { limitOfProgram } from "./limit-key.ts";

/** The arguments that turn the question tool off, for the program of `argv`; none when it has no switch. */
function switchOf(argv: string[]): string[] {
  // One argument with `=`: the switch takes a list, and would swallow a prompt that follows it.
  return limitOfProgram(argv)?.parser === "claude" ? ["--disallowedTools=AskUserQuestion"] : [];
}

/** Whether the hand-off `h` is of a shape Run that may not ask questions. */
export const asksNot = (h: unknown): boolean =>
  at(at(h, "run"), "purpose") === "shape" && at(at(h, "shape"), "may_ask") === false;

/**
 * The command `argv` of a Run of hand-off `h`, without the agent's question tool when the
 * Run is a shape Run that may not ask. `promptLast`: the prompt is the last argument, and the
 * switch goes before it.
 */
export function withoutQuestions(h: unknown, argv: string[], promptLast: boolean): string[] {
  const off = asksNot(h) ? switchOf(argv) : [];
  if (off.length === 0) return argv;
  return promptLast ? [...argv.slice(0, -1), ...off, ...argv.slice(-1)] : [...argv, ...off];
}
