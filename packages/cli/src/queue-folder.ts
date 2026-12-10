/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// After a landing the Queue brings the project's working folder along (no
// Rust counterpart): see runner-git-folder.ts for what it does and never does.

import { delegation, LandingMode } from "@hitmeup/proto";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { transport } from "./runner-git-author.ts";
import { followLanding } from "./runner-git-folder.ts";

/**
 * The note for the Ticket after the landed commit of `record` (a saved landing):
 * the base branch of the project's working folder moved to it, or the folder
 * was left as it is and the note says why. Undefined: it moved, there is no
 * folder, or nothing is to be said.
 */
export async function folderNote(
  cfg: Pick<RunnerConfig, "repos" | "git_env">,
  record: Record<string, unknown>,
): Promise<string | undefined> {
  // A group's landing moved the group's branch, not the base: the folder's base has nothing to follow.
  if (at(record, "group_branch") !== undefined && at(record, "group_branch") !== null)
    return undefined;
  const repo = at(record, "repo");
  const binding = cfg.repos[String(at(repo, "name") ?? "")];
  const [branch, landed] = [at(repo, "base"), record.head];
  if (binding?.folder === undefined || typeof branch !== "string") return undefined;
  // Branch only moves no base. A merge by a person is GitHub's own commit: the folder follows the base it made.
  const body = at(record, "body");
  if (at(body, "action") === "github_branch") return undefined;
  const merged = at(body, "action") === "github_merged" ? at(body, "base") : undefined;
  const head = typeof merged === "string" ? merged : landed;
  if (typeof head !== "string" || !delegation.sha(head)) return undefined;
  try {
    return await followLanding(transport(cfg.git_env), binding.folder, branch, head);
  } catch (e) {
    return line(
      `The working folder was left as it is: its ${branch} branch could not be checked (${(e as Error).message}).`,
      600,
    );
  }
}

/** The mode a hand-off lands with; a hand-off without one lands by Direct push. */
export function landingMode(q: unknown): LandingMode {
  const m = LandingMode.safeParse(at(q, "landing") ?? "direct");
  return m.success ? m.data : "direct";
}
