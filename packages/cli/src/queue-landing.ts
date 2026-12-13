/*
 * hitmeup — Queue landing mode routing
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { landingMode } from "./queue-folder.ts";
import { type GreenIo, landGreen, landingGithub } from "./queue-green.ts";
import { groupBranch } from "./queue-group.ts";
import { landBranch, landPerson } from "./queue-person.ts";
import type { RunnerConfig } from "./runner-config.ts";

type Obj = Record<string, unknown>;
export type GithubLanding = (io: GreenIo) => Promise<Obj | undefined>;

/** Direct GitHub landings check the base rules. Group branches never update the base here. */
export function githubLanding(
  cfg: RunnerConfig,
  repo: string,
  entry: Obj,
): GithubLanding | undefined {
  const mode = landingMode(entry);
  if (mode === "pr_green") return landGreen;
  if (mode === "pr_person") return landPerson;
  if (mode === "branch") return landBranch;
  if (groupBranch(entry) === undefined && landingGithub(cfg, repo, true) !== undefined)
    return (io) => landGreen(io, true);
  return undefined;
}

/** These results are saved locally so the worker can finish reporting after a restart. */
export function landingObserved(out: Obj): boolean {
  return (
    out.action === "github_merged" ||
    out.action === "github_branch" ||
    (out.action === "observed" && out.contains_head === true)
  );
}
