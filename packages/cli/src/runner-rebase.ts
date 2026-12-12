/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The short prompt of a rebase Run: a fix Run on a saved result that the Queue refused because
// the base moved on (the hand-off's `run.rebase` is true). The conflict folder and its section
// are the ordinary fix path's (runner-build.ts, runner-conflict.ts); this only keeps the agent
// to the conflict.

import { at } from "./json.ts";

/** Whether the hand-off `h` is that of a rebase Run. */
export const isRebase = (h: unknown): boolean =>
  at(at(h, "run"), "purpose") === "fix" && at(at(h, "run"), "rebase") === true;

/** What a rebase Run is told in place of the Ticket text, the criteria and the Request. */
export function rebaseSection(note: string): string {
  return (
    "\nThis is a short rebase Run. An earlier result of this Ticket was kept, and the Queue refused it because the base branch moved on and the result conflicts with it. " +
    "Only resolve that conflict with the base. Keep the saved result: do not redo the work, do not change what it does, and do not add anything else. What was said about it:\n" +
    `<<<\n${note}\n>>>\n`
  );
}
