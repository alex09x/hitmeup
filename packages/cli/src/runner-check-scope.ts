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
// check without it runs as written and narrows itself from HMU_CHECK_SCOPE and
// HMU_CHECK_CHANGED. Only a check the profile marks `full_only` is left for the
// full test and recorded so. In `full` mode (and with a server that sends no
// scope) the placeholder argument is removed and the check runs over the whole tree.

import { readFileSync } from "node:fs";
import { activity } from "@hitmeup/proto";
import { at } from "./json.ts";

/** The argument of a check that stands for the paths the change touches. */
export const CHANGED_PLACEHOLDER = "{changed_paths}";

/** What a left check's tail says. */
export const LEFT_TAIL = "Left for the full test: the profile marks this check full test only";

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

/** `argv` with each placeholder argument removed: in full scope the check runs over the whole tree. */
export function dropChanged(argv: string[]): string[] {
  return argv.filter((a) => a !== CHANGED_PLACEHOLDER);
}

/** Whether the profile of the hand-off marks the check at `position` as full test only (absent or empty: none). */
export function isFullOnly(handoff: unknown, position: number): boolean {
  const list = at(at(handoff, "profile"), "full_only");
  return Array.isArray(list) && list.includes(position);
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
    return `Check scope: affected. The Runner runs the profile's checks. A check that names the changed paths (${CHANGED_PLACEHOLDER}) gets only the paths the change touches; every check gets HMU_CHECK_SCOPE=affected and HMU_CHECK_CHANGED, a file with the changed paths one per line, and narrows itself. A test check should name ${CHANGED_PLACEHOLDER}, so that it serves all three uses: the affected scope, the full scope (the Runner removes that argument and the check runs the whole suite) and a repeat of tests. Only a check the profile marks full test only is recorded as left_for_full_test: it gives no result for this Ticket and runs in the full test.\n`;
  if (s === "full")
    return `Check scope: full. The Runner runs every check of the profile; a check that names the changed paths (${CHANGED_PLACEHOLDER}) runs without that argument, over the whole tree.\n`;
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
