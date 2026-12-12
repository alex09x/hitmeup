/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run whose Ticket is already on the head of main: the agent changes
// nothing and writes a marker file beside its report whose text is the
// evidence. The Run then ends "already done" with the current head of the
// base branch and that evidence: no snapshot, no checks and no push. Without
// the marker, a build that changes nothing still fails.

import { join } from "node:path";
import { delegation } from "@hitmeup/proto";
import { at } from "./json.ts";
import { type Pinned, readNamed } from "./runner-report.ts";

/** The name of the marker file in the Run folder. */
export const ALREADY_DONE_FILE = "already-done";

/** The most evidence the end carries (characters; the store's limit). */
export const EVIDENCE_CHARS = 8000;

// Four bytes a character at most.
const MARKER_BYTES = EVIDENCE_CHARS * 4;

/** The marker file the agent writes, beside the report at `report`. */
export const alreadyDoneFile = (report: string) => join(report, "..", ALREADY_DONE_FILE);

/** The evidence in the marker of the pinned Run folder; undefined when there is no marker. */
export function readEvidence(dir: Pinned): string | undefined {
  try {
    return readNamed(dir, ALREADY_DONE_FILE, MARKER_BYTES);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("the marker file of an already-done build is not a plain small file");
  }
}

/** Refuse a marker that this Run may not leave, before its tree is looked at. */
export function checkAlreadyDone(h: unknown, evidence: string): void {
  if (at(at(h, "run"), "purpose") !== "build")
    throw new Error("the already-done marker is only for a build Run");
  const n = [...evidence.trim()].length;
  if (n === 0) throw new Error("the already-done marker has no evidence");
  if (n > EVIDENCE_CHARS)
    throw new Error(
      `the evidence of the already-done marker is longer than ${EVIDENCE_CHARS} characters`,
    );
}

/** The build prompt's section on a Ticket that is already on main. */
export const alreadyDoneRules = (report: string) =>
  `\n# A Ticket that is already done\nIf, after you look, the thing this Ticket asks for is already on the head of main, do not change any file of this folder. Write the file ${alreadyDoneFile(report)} whose text is the evidence: the file and place in the code, a test that checks it, or a test run you made (at most ${EVIDENCE_CHARS} characters), and write the full report into ${report}. The Run then ends as "already done" and the Ticket goes to review, where the evidence is checked. Use it only when the requested thing is really already on main and you can prove it; if anything is missing, build it and do not write the marker. A Run that changes nothing and gives no evidence fails.\n`;

/**
 * The end of a build Run whose agent left the marker: the head of the base
 * branch as it is now (`head`) and the evidence. Throws why the marker is
 * refused: a changed tree (`changed`) or a head that is no full commit id.
 */
export function alreadyDoneEnd(
  evidence: string,
  changed: boolean,
  head: string,
): Record<string, unknown> {
  if (changed) throw new Error("the agent wrote the already-done marker but changed the files");
  if (!delegation.sha(head)) throw new Error("the head of the base branch is not a full commit id");
  return { already_done: { head_sha: head, evidence: evidence.trim() } };
}
