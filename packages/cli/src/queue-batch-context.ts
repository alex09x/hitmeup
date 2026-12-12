/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a batch landing (queue-batch-green.ts) works with: the store, the
// remote, the GitHub client, the batch's one branch, the base as last read,
// and the steps settled so far. Also the step bodies and the PR text.

import { type GitHubRepo, parseGitHubRepo } from "@hitmeup/proto";
import { type Github, GithubError, type PullRequest } from "./github.ts";
import { actionsGithub } from "./github-actions.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import type { BatchIo, BatchItem } from "./queue-batch-types.ts";
import { type Checked, checksWhy, transient, waitChecks } from "./queue-checks.ts";
import { clientFor, publishTo, pullFor } from "./queue-green.ts";
import { config, field, git_, noWord } from "./queue-job.ts";
import { PR_LAST_LINE } from "./queue-pr-body.ts";
import { transport } from "./runner-git-author.ts";
import { landingRemote } from "./runner-git-folder.ts";
import { useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

/** How often the reopen of the batch's closed PR is tried, and the wait between tries. */
const REOPEN_TRIES = 6;
const REOPEN_WAIT_MS = 5_000;

/** The batch's branch on GitHub: one per batch, the same on every retry. */
export const batchBranch = (batchId: number) => `hitmeup/batch-${batchId}`;

export const merged = (base: string): Obj => ({ action: "github_merged", base });
export const observed = (base: string): Obj => ({
  action: "observed",
  base,
  contains_head: false,
});
export const returned = (failing: string[], head: string): Obj => ({
  action: "github_returned",
  reason: "checks",
  why: checksWhy(failing, head),
});

/** The Ticket's name: the hand-off's, else the one its staging ref holds, else its entry id. */
export function ticketOf(it: BatchItem): string {
  const name = at(it.entry, "name");
  if (typeof name === "string" && name !== "") return name;
  const own = /^refs\/heads\/hmu\/queue\/([^/]+)\//.exec(it.ref)?.[1];
  return own ?? `entry ${String(at(it.entry, "id"))}`;
}

/** The PR of the batch: its title names the lead Ticket and the count, its body lists the Tickets. */
export function batchText(chain: BatchItem[]): { title: string; body: string } {
  const lead = chain[0] as BatchItem;
  const more = chain.length - 1;
  const title = `${ticketOf(lead)}${more > 0 ? ` and ${more} more` : ""} (batch of ${chain.length})`;
  const list = chain.map((it) => {
    const t = at(it.entry, "title");
    return `- ${ticketOf(it)}${typeof t === "string" && t !== "" ? `: ${line(t, 200)}` : ""}`;
  });
  return { title, body: [`Tickets:\n${list.join("\n")}`, PR_LAST_LINE].join("\n\n") };
}

/**
 * The batch's one PR: the open one; else the one an earlier pass closed by
 * deleting the branch at a terminal outcome (a restart before the steps got
 * through replays that pass), reopened, so that a replay never makes a
 * second; else a new one. A closed PR that cannot be reopened is still the
 * batch's PR: the checks are those of the commit.
 */
export async function batchPull(
  c: { client: Github; branch: string; base: string; slug: string; io: BatchIo },
  chain: BatchItem[],
): Promise<PullRequest> {
  let pulls: Awaited<ReturnType<Github["findPulls"]>>;
  try {
    pulls = await c.client.findPulls(c.branch);
  } catch (e) {
    throw noWord((e as Error).message);
  }
  const closed = pulls.filter((p) => p.state === "closed").sort((a, b) => b.number - a.number)[0];
  if (pulls.some((p) => p.state === "open") || closed === undefined)
    return pullFor(c.client, c.branch, c.base, (chain[0] as BatchItem).entry, batchText(chain));
  for (let tries = 1; ; tries++) {
    try {
      await c.client.request("PATCH", `/repos/${c.slug}/pulls/${closed.number}`, {
        state: "open",
      });
      c.io.say(`batch ${c.io.batchId}: reopened its PR ${closed.url}`);
      return closed;
    } catch (e) {
      // A passing GitHub failure (503, 429) is asked again: waiting for the checks of a PR that
      // stayed closed would never see the PR-triggered ones. A refusal leaves it closed.
      const again = e instanceof GithubError && transient(e);
      if (!again) {
        c.io.say(
          `batch ${c.io.batchId}: ${closed.url} could not be reopened: ${(e as Error).message}`,
        );
        return closed;
      }
      if (tries >= REOPEN_TRIES)
        throw noWord(`GitHub did not reopen ${closed.url}: ${(e as Error).message}`);
      c.io.say(`batch ${c.io.batchId}: ${closed.url} could not be reopened yet; asking again`);
      await c.io.env.sleep(Number(c.io.env.var("HMU_QUEUE_POLL_MS")) || REOPEN_WAIT_MS);
    }
  }
}

/** The store, the remote, the client and the branch of a batch, and its settled steps. */
export async function batchContext(io: BatchIo, items: BatchItem[]) {
  const repo = at((items[0] as BatchItem).entry, "repo");
  const [url, base, name] = [field(repo, "url"), field(repo, "base"), field(repo, "name")];
  const link: GitHubRepo | undefined = parseGitHubRepo(io.cfg.repos[name]?.github ?? "");
  if (link === undefined)
    throw config("This project has no GitHub link, so a PR landing cannot run.");
  const git = transport(io.cfg.git_env);
  const m = await git_(useStore(git, io.cfg, io.state, name));
  const remote = await landingRemote(git, m, url);
  const client = clientFor(io.env, link);
  const slug = `${link.owner}/${link.name}`;
  const actions = actionsGithub(client, slug);
  const branch = batchBranch(io.batchId);
  const steps = new Map<BatchItem, Obj>();
  /** Each item's place in the batch as handed in: the `kept` of a renew counts from its start. */
  const pos = new Map(items.map((it, i) => [it, i]));
  const c = {
    io,
    git,
    m,
    url,
    base,
    name,
    link,
    slug,
    remote,
    client,
    actions,
    branch,
    steps,
    /** The base as last read. */
    b: "",
    settle: (it: BatchItem, step: Obj) => void steps.set(it, step),
    /**
     * How many leading items of `chain` still hold when the first `kept`
     * items of the whole batch do (the landed items before the chain count
     * too: one of them that lost its lease cuts the chain as well).
     */
    held: (kept: number, chain: BatchItem[]): number => {
      let n = 0;
      while (n < chain.length && (pos.get(chain[n] as BatchItem) ?? kept) < kept) n++;
      return n;
    },
    /** The base now; fetched, so that the commits on it are in the store. */
    readBase: async (): Promise<string> => {
      c.b = await git_(git.base(m, url, base));
      return c.b;
    },
    /** Whether `head` is on base `b` (a commit the store does not hold is not: the base's history is fetched). */
    onBase: async (head: string, b: string): Promise<boolean> =>
      head === b || ((await git.isCommit(m, head)) && (await git_(git.contains(m, head, b)))),
    /** Whether the item's staged commit is in the store, on its staging ref. */
    staged: async (it: BatchItem): Promise<boolean> =>
      git.fetchCommit(m, m, it.ref, it.head).then(
        () => true,
        () => false,
      ),
    publish: (head: string) => publishTo(git, m, remote, branch, head),
    /** The batch branch goes (which closes its PR), when it is there. */
    dropBranch: async (): Promise<void> => {
      try {
        if ((await git.remote(m, remote, `refs/heads/${branch}`)) === undefined) return;
        await client.deleteBranch(branch);
      } catch (e) {
        io.say(`The branch ${branch} could not be deleted: ${(e as Error).message}`);
      }
    },
    /**
     * Wait for the checks of `it.head`, the head of a prefix of `chain`.
     * Every poll renews the leases: fewer kept than the chain ends the wait
     * with "cut"; a base that is no longer the chain's first `old` ends it with "moved".
     */
    wait: (chain: BatchItem[], it: BatchItem, pr: PullRequest): Promise<Checked<"cut" | "moved">> =>
      waitChecks(
        io,
        {
          client,
          actions,
          base,
          head: it.head,
          ticket: ticketOf(it),
          repo: name,
          prUrl: pr.url,
        },
        async () => {
          const k = await io.renew();
          if (k === "stopped") return "stopped";
          if (c.held(k.kept, chain) < chain.length) return "cut";
          if ((await c.readBase()) !== (chain[0] as BatchItem).old) return "moved";
          return undefined;
        },
      ),
  };
  return c;
}
export type BatchContext = Awaited<ReturnType<typeof batchContext>>;
