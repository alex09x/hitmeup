/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The real Git and GitHub of the Queue's end-of-group steps (queue-end.ts):
// the group's whole change is read from the Queue's own mirror of the
// repository, after the branch and the base are fetched; GitHub is the
// repository's link in the Queue's policy, with the machine's login.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseGitHubRepo } from "@hitmeup/proto";
import type { Env } from "./env.ts";
import { type Github, github } from "./github.ts";
import { groupGithub } from "./github-group.ts";
import { type EndGit, type EndGithub, type EndIo, endGroups } from "./queue-end.ts";
import { git_ } from "./queue-job.ts";
import { remove } from "./queue-prune.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { conflict } from "./runner-conflict.ts";
import { transport } from "./runner-git-author.ts";
import { landingRemote } from "./runner-git-folder.ts";
import { reviewBase } from "./runner-review-base.ts";
import { oversizedAtBase } from "./runner-review-context.ts";
import { useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

/** What the Queue worker lends to the end steps. */
export interface EndWorker {
  env: Env;
  cfg: RunnerConfig;
  state: string;
  repo: string;
  /** POST to the server's Queue routes (the path is after `/queue`). */
  call: (path: string, body: unknown) => Promise<Obj>;
  say: (text: string) => void;
}

const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];

/** The end steps of every group of the Queue's repository, once; how many steps were done. */
export async function runEnd(o: EndWorker): Promise<number> {
  const binding = o.cfg.repos[o.repo];
  const link = parseGitHubRepo(binding?.github ?? "");
  // A repository with no GitHub link has no PR to open: its groups wait for one.
  if (binding === undefined || link === undefined) return 0;
  const git = transport(o.cfg.git_env);
  const tools = async (): Promise<Pick<EndIo, "git" | "github">> => {
    const m = await git_(useStore(git, o.cfg, o.state, o.repo));
    const client: Github = github({
      repo: `${link.owner}/${link.name}`,
      ...(o.env.var("HMU_GITHUB_API") !== undefined
        ? { apiBase: o.env.var("HMU_GITHUB_API") as string }
        : {}),
      ...(o.env.var("HMU_GH") !== undefined ? { gh: o.env.var("HMU_GH") as string } : {}),
    });
    const extra = groupGithub(client, `${link.owner}/${link.name}`);
    const gh: EndGithub = {
      findOpenPull: (head) => client.findOpenPull(head),
      openPull: (a) => client.openPull(a),
      branchRules: (b) => client.branchRules(b),
      checkState: (sha, required) => client.checkState(sha, required),
      checkNames: (sha) => client.checkNames(sha),
      failureNotes: extra.failureNotes,
      pullState: (n) => client.pullState(n),
      mergePull: extra.mergePull,
      updateBranch: extra.updateBranch,
      mergedHead: extra.mergedHead,
      mergedSha: extra.mergedSha,
      closeIssue: extra.closeIssue,
    };
    const reads: EndGit = {
      deleteBranch: async (branch) => {
        const remote = await git_(landingRemote(git, m, binding.url));
        await remove(git, m, remote, branch);
      },
      heads: async (branch) => ({
        base: await git_(git.base(m, binding.url, binding.base)),
        head: await git_(git.base(m, binding.url, branch)),
      }),
      // A failed read is an error: the review never gets a substitute for the patch.
      diff: (base, head) => git.ok(m, [...DIFF, `${base}...${head}`]),
      files: async (old, head) =>
        (await git.ok(m, [...DIFF, "--name-only", "-z", old, head])).split("\0").filter(Boolean),
      conflicts: async (base, head) => {
        const out = join(mkdtempSync(join(tmpdir(), "hmu-sync-")), "conflict.raw");
        try {
          return (await conflict(git, m, base, head, out))?.paths ?? [];
        } finally {
          rmSync(dirname(out), { recursive: true, force: true });
        }
      },
      oversizedAtBase: async (base, head) => {
        const from = await reviewBase(git, m, base, head);
        const paths = await reads.files(from, head);
        return oversizedAtBase(git, m, from, paths);
      },
    };
    return { git: reads, github: gh };
  };
  return endGroups({ call: o.call, repo: o.repo, say: o.say }, tools);
}
