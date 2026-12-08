/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// "PR, merged by a person" and "Branch only" (no Rust counterpart).
//
// PR merged by a person: the landing commit goes to the Ticket's one stable
// branch, the PR of that branch is found or opened (never a second one), and
// the PR is watched. Merged (by a person or GitHub's auto-merge): the Ticket is
// Done, its branch is deleted, and the folder follows GitHub's base as after any
// landing. Closed without merge: the Ticket returns with that reason. The base
// moved while the PR is open: the entry goes back to be rebuilt on the new base
// and the same branch is pushed again, as in the green mode. Every step reads
// GitHub and the remote first, so a restart resumes and repeats nothing.
//
// Branch only: the commit goes to the Ticket's branch, no PR is opened, the
// Ticket is Done with the branch link and the branch stays.

import { fail } from "./failure.ts";
import { GithubError, type PullRequest } from "./github.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { type Context, context, type GreenIo, publish, pullFor, transient } from "./queue-green.ts";
import { field, git_, noWord } from "./queue-job.ts";

type Obj = Record<string, unknown>;

const POLL_MS = 15_000;
const MAX_ERRORS = 20;

const closed = (pr: { url: string }): Obj => ({
  action: "github_returned",
  reason: "closed",
  why: line(`The pull request ${pr.url} was closed without merge.`, 600),
});

/** What became of the PR this landing's commit already went through, if it did: merged, or closed. */
async function ended(c: Context): Promise<Obj | undefined> {
  const found = await c.client.findPulls(c.branch);
  if (found.some((p) => p.state === "open")) return undefined;
  const own = found.find((p) => p.headSha === c.head && p.state !== "open");
  if (own === undefined) return undefined;
  if (own.state === "closed") return closed(own);
  return c.finished(await git_(c.git.base(c.m, c.url, c.base)));
}

/** Land entry `io.landing` through a PR a person merges; the evidence to record, or undefined when stopped. */
export async function landPerson(io: GreenIo): Promise<Obj | undefined> {
  const c = await context(io);
  const { q, link, git, m, url, base, name, branch, client, seen, moved, finished } = c;
  const first = await seen();
  if (first.kind === "landed") return finished(first.base);
  try {
    const done = await ended(c);
    if (done !== undefined) return done;
  } catch (e) {
    throw noWord((e as Error).message);
  }
  if (first.kind === "moved") return moved(first.base);
  await publish(c);
  // A person may have merged or closed the PR between the look above and the push.
  try {
    const done = await ended(c);
    if (done !== undefined) return done;
  } catch (e) {
    throw noWord((e as Error).message);
  }

  const pr: PullRequest = await pullFor(client, branch, base, name, field(q, "title"));
  await io.report({
    action: "github_waiting",
    pr_number: pr.number,
    pr_url: pr.url,
    branch,
    branch_url: `${link.link}/tree/${branch}`,
  });
  io.say(`${field(q, "name")}: waiting for a person to merge ${pr.url}`);
  if (io.env.var("HMU_QUEUE_ENDS_AFTER_WAIT") !== undefined)
    throw fail("client.test", "ended while waiting for a person");

  let errors = 0;
  for (;;) {
    if (await io.renew()) return undefined;
    try {
      const st = await client.pullState(pr.number);
      if (st === "merged") return finished(await git_(git.base(m, url, base)));
      if (st === "closed") return closed(pr);
      const now = await seen();
      if (now.kind === "landed") return finished(now.base);
      // A merge may be on its way (a squash is not the commit): only a PR still open means the base moved under it.
      if (now.kind === "moved" && (await client.pullState(pr.number)) === "open")
        return moved(now.base);
      errors = 0;
    } catch (e) {
      if (!(e instanceof GithubError) || !transient(e)) throw noWord((e as Error).message);
      if (++errors > MAX_ERRORS) throw noWord(`GitHub did not answer: ${e.message}`);
      io.say(`${field(q, "name")}: GitHub gave no answer (${line(e.message, 200)}); asking again`);
    }
    const stopped = await Promise.race([
      io.env.sleep(POLL_MS).then(() => false),
      io.stopped.then(() => true),
    ]);
    if (stopped) return undefined;
  }
}

/** Land entry `io.landing` on its branch alone: no PR; the Ticket is Done with the branch link. */
export async function landBranch(io: GreenIo): Promise<Obj> {
  const c = await context(io);
  await publish(c);
  const branch = c.branch;
  io.say(`${at(c.q, "name")}: the commit is on branch ${branch}`);
  return { action: "github_branch", branch, branch_url: `${c.link.link}/tree/${branch}` };
}
