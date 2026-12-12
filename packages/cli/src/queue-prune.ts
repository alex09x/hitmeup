/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue removes the Run branches `hmu/<ticket>/<run>` of a closed Request
// (no Rust counterpart). After a pass it asks the server for the closed
// Requests of its repository that are not reported cleaned, and for each
// branch that is not held by a landing Ticket and is not the head of an open
// PR it deletes the branch in the project's store and on the remote, if it is
// there. A Request is reported cleaned when nothing is left in it but
// branches kept for an open PR. A branch that is held, a deletion that failed,
// and a GitHub that could not say whether a PR is open keep the Request
// listed: the next pass tries again. Nothing here fails a landing.

import { ClientError } from "@hitmeup/client";
import { parseGitHubRepo, runClean } from "@hitmeup/proto";
import type { Env } from "./env.ts";
import { type Github, github } from "./github.ts";
import { line } from "./msgfmt.ts";
import { config, git_ } from "./queue-job.ts";
import type { RunnerConfig } from "./runner-config.ts";
import type { Git } from "./runner-git.ts";
import { transport } from "./runner-git-author.ts";
import { landingRemote } from "./runner-git-folder.ts";
import { isStore, useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

/** What the pruning needs of the Queue worker. */
export interface Pruning {
  cfg: RunnerConfig;
  state: string;
  repo: string;
  /** The routes' root, `/v1/projects/<id>/queue`. */
  root: string;
  call: (path: string, body: unknown) => Promise<Obj>;
  say: (text: string) => void;
  /** GitHub of the repository's link; undefined when it has none (then no PR can be open). */
  pulls: Pick<Github, "findOpenPull"> | undefined;
  /** When given, filled with what the pass removed and kept (the one-off `queue prune` reports it). */
  tally?: Tally;
}

/** What a pass did with the branches: how many were deleted, and how many stayed, by reason. */
export interface Tally {
  removed: number;
  kept: Map<string, number>;
}

export const newTally = (): Tally => ({ removed: 0, kept: new Map() });

const keep = (t: Tally | undefined, why: string) => {
  if (t !== undefined) t.kept.set(why, (t.kept.get(why) ?? 0) + 1);
};

/** The line the one-off command prints: the number removed and the number kept, with why. */
export function tallyLine(t: Tally): string {
  const kept = [...t.kept.values()].reduce((a, b) => a + b, 0);
  const why = [...t.kept].map(([r, n]) => `${n} ${r}`).join(", ");
  return `Run branches: removed ${t.removed}, kept ${kept}${why === "" ? "" : ` (${why})`}`;
}

/** A server that predates the route has nothing to clean. */
const unknownRoute = (e: unknown) =>
  e instanceof ClientError && e.server !== undefined && e.server.code === "not_found";

/** Only a per-Run branch is ever deleted: never a group branch, the base or anything else. */
const RUN_BRANCH = /^hmu\/(?!group\/)[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** GitHub of the repository's link, with the machine's login; undefined when the repository has no link. */
export function pruneGithub(
  env: Env,
  cfg: RunnerConfig,
  repo: string,
): Pick<Github, "findOpenPull"> | undefined {
  const link = parseGitHubRepo(cfg.repos[repo]?.github ?? "");
  if (link === undefined) return undefined;
  return github({
    repo: `${link.owner}/${link.name}`,
    ...(env.var("HMU_GITHUB_API") !== undefined
      ? { apiBase: env.var("HMU_GITHUB_API") as string }
      : {}),
    ...(env.var("HMU_GH") !== undefined ? { gh: env.var("HMU_GH") as string } : {}),
  });
}

/** Delete `branch` in the store and, if it is there, on the remote; whether it was anywhere. */
export async function remove(
  git: Git,
  store: string,
  remote: string,
  branch: string,
): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  let was = false;
  if ((await git.remote(store, store, ref)) !== undefined) {
    await git.ok(store, ["branch", "-D", "--", branch]);
    was = true;
  }
  if (isStore(store, remote)) return was;
  const sha = await git.remote(store, remote, ref);
  if (sha !== undefined) {
    await git.deleteRef(store, remote, ref, sha);
    was = true;
  }
  return was;
}

/** How one Request ended: whether the server may stop listing it. */
async function pruneRequest(
  o: Pruning,
  git: Git,
  store: string,
  remote: string,
  r: runClean.ClosedRequest,
): Promise<boolean> {
  let settled = true;
  for (const b of r.branches) {
    if (!RUN_BRANCH.test(b.branch)) {
      o.say(`${r.request}: the server named a branch that is not a Run branch: ${b.branch}`);
      keep(o.tally, "not a Run branch");
      continue;
    }
    if (b.held) {
      settled = false;
      keep(o.tally, "held by a landing Ticket");
      continue;
    }
    try {
      if (o.pulls !== undefined && (await o.pulls.findOpenPull(b.branch)) !== undefined) {
        keep(o.tally, "with an open PR");
        continue;
      }
      if ((await remove(git, store, remote, b.branch)) && o.tally !== undefined) o.tally.removed++;
    } catch (e) {
      settled = false;
      keep(o.tally, "not deleted: an error");
      o.say(
        `${r.request}: the branch ${b.branch} stays for now. ${line((e as Error).message, 400)}`,
      );
    }
  }
  return settled;
}

/** One cleaning of the closed Requests of the Queue's repository; how many Requests were reported cleaned. */
export async function pruneClosed(o: Pruning): Promise<number> {
  const binding = o.cfg.repos[o.repo];
  if (binding === undefined) throw config("The Queue policy has no repository binding.");
  let reply: Obj;
  try {
    reply = await o.call(`${o.root}/cleanup`, { repo: o.repo });
  } catch (e) {
    if (unknownRoute(e)) return 0;
    throw e;
  }
  const list = runClean.CleanupList.safeParse(reply);
  if (!list.success) throw config("The server's list of closed Requests cannot be read.");
  if (list.data.requests.length === 0) return 0;
  const git = transport(o.cfg.git_env);
  const store = await git_(useStore(git, o.cfg, o.state, o.repo));
  const remote = await git_(landingRemote(git, store, binding.url));
  let cleaned = 0;
  for (const r of list.data.requests) {
    if (!(await pruneRequest(o, git, store, remote, r))) continue;
    try {
      await o.call(`${o.root}/cleanup/${encodeURIComponent(r.request)}/done`, { repo: o.repo });
      cleaned++;
      o.say(`${r.request}: its Run branches are cleaned`);
    } catch (e) {
      o.say(`${r.request}: the report of the cleaning waits. ${line((e as Error).message, 400)}`);
    }
  }
  return cleaned;
}
