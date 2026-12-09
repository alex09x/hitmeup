/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fix round that changes no code (no Rust reference): the review asked only
// for a better report, so the agent writes a marker file beside its report
// instead of touching the tree. The Run then ends "unchanged", naming the
// head of the candidate it started from, with the new report: no snapshot, no
// checks and no push.

import { join } from "node:path";
import { delegation } from "@hitmeup/proto";
import { at } from "./json.ts";
import { type Pinned, readNamed } from "./runner-report.ts";

/** The name of the marker file in the Run folder. */
export const UNCHANGED_FILE = "unchanged";

const MARKER_BYTES = 1024;

/** The marker file the agent writes, beside the report at `report`. */
export const unchangedFile = (report: string) => join(report, "..", UNCHANGED_FILE);

/** Whether the agent left the marker in the pinned Run folder. */
export function readMarker(dir: Pinned): boolean {
  try {
    readNamed(dir, UNCHANGED_FILE, MARKER_BYTES);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error("the marker file of an unchanged fix is not a plain small file");
  }
}

/** The fix prompt's section on a round that needs no code change. */
export const unchangedRules = (report: string) =>
  `\n# A fix that needs no code change\nIf the review asks only for a better report and no code has to change, do not touch the files of this folder. Write the file ${unchangedFile(report)} (any short text, for example "unchanged") and write the full report into ${report}. The Ticket then goes back to review with the same candidate and your new report. Use it only for that; if any file has to change, change it and do not write the marker.\n`;

/**
 * The end of a fix Run whose agent left the marker: the candidate's head from
 * the hand-off. Throws why the marker is refused: not a fix Run, a changed
 * tree (`changed`), or no candidate in the hand-off.
 */
export function unchangedEnd(h: unknown, changed: boolean): Record<string, unknown> {
  if (at(at(h, "run"), "purpose") !== "fix")
    throw new Error("the unchanged marker is only for a fix Run");
  if (changed) throw new Error("the agent wrote the unchanged marker but changed the files");
  const head = at(at(h, "previous"), "head_sha");
  if (typeof head !== "string" || !delegation.sha(head))
    throw new Error(
      "the unchanged marker needs the candidate of the fix, and the hand-off has none",
    );
  return { unchanged: { head_sha: head } };
}
