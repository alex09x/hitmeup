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

import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Failure } from "./failure.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { checkBinding } from "./queue-cleanup.ts";
import { behindCount, ensureBranch, groupBranch, syncBranch } from "./queue-group.ts";
import { config, field, git_ } from "./queue-job.ts";
import { landMerges, reportSyncConflict, unknownRoute } from "./queue-merges.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { Git } from "./runner-git.ts";
import { machineIdentity, transport } from "./runner-git-author.ts";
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

/**
 * Land the finished group merges first, so a branch the merge Run brought up to date is not found
 * in conflict again by the sync below. A merge that cannot be landed now is said and tried again
 * in the next pass; it holds nothing else back. How many were landed.
 */
async function landFinished(o: Branching): Promise<number> {
  try {
    return await landMerges(o, (d, p) =>
      reportBehind(o, p.git, p.m, p.url, d.base, d.branch, d.code),
    );
  } catch (e) {
    if ((e as Failure).errorCode === "client.test") throw e;
    o.say(`Group merges are not landed now: ${line((e as Error).message, 600)}`);
    return 0;
  }
}

/** Make the branch of every started group of the repository that has none; how many were made or reported. */
export async function makeBranches(o: Branching): Promise<number> {
  const landed = await landFinished(o);
  let reply: Obj;
  try {
    reply = await o.call(`${o.root}/branches`, { repo: o.repo });
  } catch (e) {
    if (unknownRoute(e)) return landed;
    throw e;
  }
  const pending = at(reply, "groups");
  const list = Array.isArray(pending) ? pending : [];
  const kept = at(reply, "made");
  const follow = Array.isArray(kept) ? kept : [];
  if (list.length === 0 && follow.length === 0) return landed;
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
  await followBase(o, m, url, base, follow, git);
  return landed + list.length + follow.length;
}

/**
 * Bring each made branch of a started group up to date with the base, so branches follow it
 * between landings. A branch that does not merge stays as it was; the landing says why. After
 * each attempt the number of base commits the branch still lacks goes to the server (the card of
 * the group shows it); `reader` is a Git that only reads, used when there is no identity to merge.
 */
async function followBase(
  o: Branching,
  m: string,
  url: string,
  base: string,
  made: unknown[],
  reader: Git,
) {
  if (made.length === 0) return;
  let git: Git | undefined;
  try {
    git = new Git(o.cfg.git_env, await machineIdentity(m));
  } catch (e) {
    // No identity to commit a merge with: the branches stay as they are, and a landing says so.
    o.say(`Group branches are not brought up to date: ${(e as Error).message}`);
  }
  for (const g of made) {
    const branch = groupBranch({ group_branch: at(g, "branch") });
    const code = at(g, "code");
    if (branch === undefined || typeof code !== "string") continue;
    if (git !== undefined) {
      const scratch = join(tmpdir(), `hmu-sync-${process.pid}-${code}`);
      const r = await syncBranch(git, m, url, base, branch, scratch);
      if ("conflicts" in r) {
        o.say(`${code}: the base does not merge into ${branch}; it is left as it was`);
        // A merge Run is wanted, with no Ticket waiting; the branch itself stays as it was.
        await reportSyncConflict(o, code, base, branch, r.conflicts);
      } else if (r.moved) o.say(`${code}: branch ${branch} is brought up to date with ${base}`);
    }
    await reportBehind(o, git ?? reader, m, url, base, branch, code);
  }
}

/** Measure how far `branch` is behind the base and tell the server; a failure here is said, never fatal. */
async function reportBehind(
  o: Branching,
  git: Git,
  m: string,
  url: string,
  base: string,
  branch: string,
  code: string,
) {
  try {
    const { behind, commit } = await behindCount(git, m, url, base, branch);
    await o.call(`${o.root}/branches/${encodeURIComponent(code)}/behind`, {
      repo: o.repo,
      behind,
      base,
      commit,
    });
  } catch (e) {
    if (!unknownRoute(e))
      o.say(
        `${code}: how far ${branch} is behind ${base} is not reported: ${(e as Error).message}`,
      );
  }
}
