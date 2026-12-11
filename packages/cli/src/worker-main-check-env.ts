/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the main check lane (worker-main-check.ts) needs from this machine, as
// the worker has it: a bare clone of each repository kept in the worker's
// state (fetched from the address the project's grant names, never written
// to), the head of the base branch read through it, and the machine's trust:
// the `check` profile must be one of the owner's local templates and the
// command one of its checks. The lane does not grant trust.

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Git } from "./runner-git.ts";
import { baseCommit } from "./runner-git-fetch.ts";
import type { Grant } from "./worker-install.ts";
import type { MainDeps, MainRepo } from "./worker-main-check.ts";
import { type Policy, templateError } from "./worker-policy.ts";
import { stateDir } from "./worker-state.ts";

/** Why the check of `g` may not run on this machine; undefined when it may. */
export function untrustedReason(p: Policy, g: MainRepo): string | undefined {
  const t = p.templates[g.check.profile];
  const hint = `Add the template "${g.check.profile}" with this command to this machine's policy.`;
  if (t === undefined)
    return `the check profile "${g.check.profile}" is not trusted on this machine. ${hint}`;
  const bad = templateError(t);
  if (bad !== undefined) return `the check profile "${g.check.profile}" is not usable: ${bad}`;
  const same = (a: string[]) => JSON.stringify(a) === JSON.stringify(g.check.argv);
  if (!t.checks.some(same))
    return `the main check command is not one of the checks of the trusted profile "${g.check.profile}". ${hint}`;
  return undefined;
}

/** The bare clone of a repository of a project in the worker's state. */
export const cloneOf = (config: string, projectId: string, repo: string): string =>
  join(stateDir(config), "main-check", projectId, `${repo}.git`);

/** The lane's dependencies on this machine: the grants give each repository's address. */
export function machineDeps(config: string, p: Policy, grants: Grant[]): MainDeps {
  const git = new Git(["PATH", "HOME", "SSH_AUTH_SOCK"]);
  return {
    git,
    untrusted: (g) => untrustedReason(p, g),
    async head(g) {
      const grant = grants.find((x) => x.project_id === g.project_id && x.repo.name === g.repo);
      if (grant === undefined)
        throw new Error(
          "this machine has no grant for the repository, so it has no address to read",
        );
      const mirror = cloneOf(config, g.project_id, g.repo);
      if (!existsSync(mirror)) {
        mkdirSync(join(mirror, ".."), { recursive: true, mode: 0o700 });
        await git.plain(join(mirror, ".."), ["init", "--bare", "--quiet", mirror]);
      }
      return { mirror, sha: await baseCommit(git, mirror, grant.repo.url, g.branch) };
    },
  };
}
