/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue makes the branch of a group when the group starts (no Rust
// counterpart): it asks the server for the started groups of its repository
// whose branch is not made, makes each from the repository base as it is now,
// and reports it made. No Request of the group is shaped or built before
// that, and the branch does not move with the base afterwards. Making a
// branch that is there and reporting it again change nothing, so a Queue that
// stopped between the two steps finishes them after a restart.

import { ClientError } from "@hitmeup/client";
import { at } from "./json.ts";
import { checkBinding } from "./queue-cleanup.ts";
import { ensureBranch, groupBranch } from "./queue-group.ts";
import { config, field, git_ } from "./queue-job.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { transport } from "./runner-git-author.ts";
import { useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

/** What the Queue needs of the server to make the branches: a signed-in call and the routes' root. */
export interface Branching {
  cfg: RunnerConfig;
  state: string;
  repo: string;
  root: string;
  call: (path: string, body: unknown) => Promise<Obj>;
  say: (text: string) => void;
}

/** A server that predates the route has no group to make a branch for. */
const unknownRoute = (e: unknown) =>
  e instanceof ClientError && e.server !== undefined && e.server.code === "not_found";

/** Make the branch of every started group of the repository that has none; how many were made or reported. */
export async function makeBranches(o: Branching): Promise<number> {
  let reply: Obj;
  try {
    reply = await o.call(`${o.root}/branches`, { repo: o.repo });
  } catch (e) {
    if (unknownRoute(e)) return 0;
    throw e;
  }
  const list = at(reply, "groups");
  if (!Array.isArray(list) || list.length === 0) return 0;
  const bound = at(reply, "repo");
  checkBinding(o.cfg, { repo: bound });
  const [name, url, base] = [field(bound, "name"), field(bound, "url"), field(bound, "base")];
  const git = transport(o.cfg.git_env);
  const m = await git_(useStore(git, o.cfg, o.state, name));
  for (const g of list) {
    const branch = groupBranch({ group_branch: at(g, "branch") });
    const code = at(g, "code");
    if (branch === undefined || typeof code !== "string")
      throw config("The server named a group branch the Queue cannot read.");
    const [project, group] = [at(g, "project"), at(g, "group")];
    if (typeof project !== "string" || typeof group !== "string")
      throw config("The server did not name the owner of a group branch; update the server.");
    const made = await ensureBranch(git, m, url, base, branch, { project, group });
    await o.call(`${o.root}/branches/${encodeURIComponent(code)}/made`, {
      repo: o.repo,
      branch: made,
    });
    o.say(`${code}: branch ${made} is made from ${base}`);
  }
  return list.length;
}
