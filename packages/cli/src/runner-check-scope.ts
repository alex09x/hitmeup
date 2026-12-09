/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Ticket test scope as the Runner applies it to a profile's checks. In
// `affected` mode a check that names the changed paths through the
// placeholder runs once, with the paths the change touches in its place; a
// check without it is left for the full test and recorded so. In `full`
// mode (and with a server that sends no scope) every check runs as written.

import { readFileSync } from "node:fs";
import { activity } from "@hitmeup/proto";
import { at } from "./json.ts";

/** The argument of a check that stands for the paths the change touches. */
export const CHANGED_PLACEHOLDER = "{changed_paths}";

/** What a left check's tail says. */
export const LEFT_TAIL = "Left for the full test: this check does not name the changed paths";

/** What a left check's tail says when the change touches no path. */
export const LEFT_EMPTY_TAIL = "Left for the full test: the change touches no path";

export type TestScope = "affected" | "full";

/** The scope the hand-off names; `full` when it names none (a server before the setting). */
export function testScope(handoff: unknown): TestScope {
  return at(handoff, "test_scope") === "affected" ? "affected" : "full";
}

/** Whether `argv` names the changed paths. */
export const namesChanged = (argv: string[]): boolean => argv.includes(CHANGED_PLACEHOLDER);

/** `argv` with each placeholder argument replaced by the changed paths, one argument each. */
export function expandChanged(argv: string[], paths: string[]): string[] {
  return argv.flatMap((a) => (a === CHANGED_PLACEHOLDER ? paths : [a]));
}

/** The paths of a NUL-terminated listing file, in order. */
export function readPaths(file: string): string[] {
  return readFileSync(file, "utf8")
    .split("\0")
    .filter((p) => p !== "");
}

/** What an agent is told about the scope the Runner's checks run in; empty when the hand-off names none. */
export function scopeNote(handoff: unknown): string {
  const s = at(handoff, "test_scope");
  if (s === "affected")
    return `Check scope: affected. The Runner runs only the checks that name the changed paths (${CHANGED_PLACEHOLDER}), restricted to the paths the change touches; the other checks are recorded as left_for_full_test: they give no result for this Ticket and run in the full test.\n`;
  if (s === "full") return "Check scope: full. The Runner runs every check of the profile.\n";
  return "";
}

/** A check left for the full test: it ran no command and is not a failure. */
export function leftFact(argv: string[], tail: string = LEFT_TAIL): Record<string, unknown> {
  return {
    argv,
    shown: activity.shown(argv),
    exit: null,
    secs: 0,
    tail,
    skipped: true,
    left: true,
  };
}
