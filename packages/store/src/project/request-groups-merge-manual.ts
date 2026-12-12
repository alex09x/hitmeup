/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The text of the manual merge (no Rust counterpart): what the lead does by
// hand once the group merge Run failed its attempts (request-groups-merge.ts).

import { GROUP_MERGE_ATTEMPTS } from "@hitmeup/proto";

/** The note a Ticket gets while it waits on a group-branch conflict; only such waits end with the sync. */
export const CONFLICT_NOTE = "Waits for the lead on the group branch: ";

/** A Ticket's note holds 1,000 characters; the manual text fits it whole after CONFLICT_NOTE. */
export const MANUAL_MAX = 1_000 - CONFLICT_NOTE.length;

/** A branch name of at most 255 characters (the wire's limit), so the steps always fit. */
const clip = (name: string) => (name.length > 255 ? `${name.slice(0, 254)}…` : name);

/** The conflicting paths that fit in `room` characters: whole paths, then how many more. */
function pathList(paths: string[], room: number): string {
  const more = (k: number) => (paths.length > k ? ` and ${paths.length - k} more.` : ".");
  for (let k = paths.length; k > 0; k--) {
    const text = `${paths.slice(0, k).join(", ")}${more(k)}`;
    if (text.length <= room) return text;
  }
  const first = paths[0];
  if (first === undefined) return "not named by git.";
  // Not even one whole path fits: the first one, cut.
  return `${first.slice(0, Math.max(0, room - more(1).length - 1))}…${more(1)}`;
}

/**
 * What a person (the lead) does by hand once the merge Run failed twice: the
 * steps first, then as many conflicting paths as fit. One text for the
 * waiting Tickets' note (after CONFLICT_NOTE) and the group's card, at most
 * MANUAL_MAX characters, so neither surface cuts it.
 */
export function manualText(branch: string, base: string, paths: string[]): string {
  const head = [
    `The merge Run failed ${GROUP_MERGE_ATTEMPTS} times. Merge by hand: check out the group branch ${clip(branch)},`,
    `merge the base ${clip(base)} into it, resolve the conflicts, and push the branch.`,
    "The waiting Tickets go back to the Queue once the branch is up to date.",
    "Conflicting paths: ",
  ].join(" ");
  return `${head}${pathList(paths, MANUAL_MAX - head.length)}`;
}
