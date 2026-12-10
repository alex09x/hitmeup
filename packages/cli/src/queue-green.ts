/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// "PR, land on green checks" (no Rust counterpart). The landing commit the Queue
// built on the current base goes to the Ticket's one stable branch on GitHub
// (with a lease), a PR for that branch is found or opened (never a second one),
// and the required checks of that exact commit are polled. Green: the same
// commit moves the base by fast-forward, which GitHub shows as the PR merged,
// and the Ticket's branch is deleted. Red: the Ticket returns with the names of
// the failing checks. The base moved: the entry goes back to be rebuilt on the
// new base (the next pass force-pushes the same branch with a lease and waits
// again). Everything here can be repeated after a restart: the branch, the PR
// and the base are read first, and nothing is done twice.
//
// A red check is given one more try: only the failed jobs of the commit's
// workflow runs are rerun, once per commit (queue-rerun.ts keeps that on this
// machine). If the checks then pass, the tests that failed are reported flaky
// (one Request per test on the server) and the landing goes on; if they fail
// again, the Ticket returns as above.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { type GitHubRepo, parseGitHubRepo } from "@hitmeup/proto";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import { type Github, GithubError, github, type PullRequest } from "./github.ts";
import { actionsGithub, type GithubActions } from "./github-actions.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { config, field, git_, noWord } from "./queue-job.ts";
import { pullBody } from "./queue-pr-body.ts";
import {
  batchesOfFlakyChecks,
  keepRerun,
  recoverRerun,
  rerunProgress,
  startRerun,
} from "./queue-rerun.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { transport } from "./runner-git-author.ts";
import { landingRemote } from "./runner-git-folder.ts";
import { updateBase } from "./runner-git-merge.ts";
import { useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

/** How often the checks are asked about, and how many answers in a row may fail. */
const POLL_MS = 15_000;
const MAX_ERRORS = 20;

/** What the Queue needs from its worker while a GitHub landing waits. */
export interface GreenIo {
  env: Env;
  state: string;
  cfg: RunnerConfig;
  /** The entry with its `old`, `head` and `staging_ref`. */
  landing: Obj;
  say(text: string): void;
  /** Renew the entry's lease; true when the Queue was stopped meanwhile. */
  renew(): Promise<boolean>;
  /** Report a GitHub step to the server. */
  report(body: Obj): Promise<Obj>;
  /** Report the tests that failed and then passed on the one rerun (the server marks them flaky). */
  flaky(body: Obj): Promise<Obj>;
  stopped: Promise<unknown>;
}

/** The Ticket's branch on GitHub: one per Ticket, outside `hmu/`, the same on every retry. */
export const ticketBranch = (name: string) =>
  `hitmeup/${name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;

const TICKET_FILE = "green-ticket.json";
/** What the hand-off says of the Ticket besides its name and title, for the PR's description. */
const TICKET_KEYS = ["request_code", "ticket_n", "ticket_count", "text", "issue", "issue_url"];

/**
 * The landing `q` with its Ticket's name and title. A hand-off that resumes a
 * landing names no Ticket, so what the Queue was told while it checked is kept
 * on this machine; without it the branch is named from the staging ref, which
 * holds the Ticket's id: the branch stays the same on every retry either way.
 */
export function withTicket(state: string, q: Obj): Obj {
  const [id, name, title] = [at(q, "id"), at(q, "name"), at(q, "title")];
  if (typeof name === "string" && typeof title === "string") {
    const kept = Object.fromEntries(TICKET_KEYS.map((k) => [k, at(q, k)]));
    files.save(state, TICKET_FILE, JSON.stringify({ id, name, title, ...kept }));
    return q;
  }
  try {
    const saved = JSON.parse(readFileSync(join(state, TICKET_FILE), "utf8")) as Obj;
    if (saved.id === id) return { ...saved, ...q, name: saved.name, title: saved.title };
  } catch {
    // Not kept: the staging ref names the Ticket.
  }
  const own = /^refs\/heads\/hmu\/queue\/([^/]+)\//.exec(field(q, "staging_ref"))?.[1];
  if (own === undefined) throw config("The Queue hand-off names no Ticket.");
  return { ...q, name: own, title: own };
}

/** Whether a GitHub answer is worth asking again for: not a refusal of this machine's login or request. */
export function transient(e: GithubError): boolean {
  if (/no GitHub login/.test(e.message)) return false;
  return e.status === undefined || e.status >= 500 || e.status === 429 || e.status === 403;
}

export type Seen =
  | { kind: "open" }
  | { kind: "landed"; base: string }
  | { kind: "moved"; base: string };

/** What every GitHub landing starts from: the entry, the store, the client, the branch and what the base shows. */
export async function context(io: GreenIo) {
  const q = withTicket(io.state, io.landing);
  const repo = at(q, "repo");
  const [url, base, name] = [field(repo, "url"), field(repo, "base"), field(repo, "name")];
  const link: GitHubRepo | undefined = parseGitHubRepo(io.cfg.repos[name]?.github ?? "");
  if (link === undefined)
    throw config("This project has no GitHub link, so a PR landing cannot run.");
  const git = transport(io.cfg.git_env);
  const m = await git_(useStore(git, io.cfg, io.state, name));
  const [old, head, ref] = [field(q, "old"), field(q, "head"), field(q, "staging_ref")];
  const branch = ticketBranch(field(q, "name"));
  const remote = await landingRemote(git, m, url);
  const client: Github = github({
    repo: `${link.owner}/${link.name}`,
    ...(io.env.var("HMU_GITHUB_API") !== undefined
      ? { apiBase: io.env.var("HMU_GITHUB_API") as string }
      : {}),
    ...(io.env.var("HMU_GH") !== undefined ? { gh: io.env.var("HMU_GH") as string } : {}),
  });
  await git_(git.fetchCommit(m, m, ref, head));

  /** Where the base is now, against the commit this landing is for. */
  const seen = async (): Promise<Seen> => {
    const b = await git_(git.base(m, url, base));
    if (b === head) return { kind: "landed", base: b };
    if (b === old) return { kind: "open" };
    const has = await git_(git.contains(m, head, b));
    return has ? { kind: "landed", base: b } : { kind: "moved", base: b };
  };
  const moved = (b: string): Obj => ({ action: "observed", base: b, contains_head: false });
  /** The landing is on the base: the Ticket's branch goes; the PR is merged by GitHub itself. */
  const finished = async (b: string): Promise<Obj> => {
    try {
      await client.deleteBranch(branch);
    } catch (e) {
      io.say(`The branch ${branch} could not be deleted: ${(e as Error).message}`);
    }
    return { action: "github_merged", base: b };
  };

  return {
    q,
    link,
    git,
    m,
    url,
    base,
    name,
    old,
    head,
    branch,
    remote,
    client,
    seen,
    moved,
    finished,
  };
}
export type Context = Awaited<ReturnType<typeof context>>;

/** The commit goes to the Ticket's branch; a branch that already holds another commit is replaced under a lease. */
export async function publish(c: Context): Promise<void> {
  if (at(c.q, "read_only") === true) {
    const hold = at(c.q, "hold_reason");
    throw config(typeof hold === "string" ? hold : "The landing waits for a person.");
  }
  const spec = `refs/heads/${c.branch}`;
  const tip = await git_(c.git.remote(c.m, c.remote, spec));
  if (tip === c.head) return;
  const pushed = await c.git.pushWithLease(
    c.m,
    c.remote,
    `--force-with-lease=${spec}:${tip ?? ""}`,
    `${c.head}:${spec}`,
  );
  if (pushed !== undefined) throw noWord(pushed.why);
}

/** Land entry `io.landing` by its PR; the evidence the server records, or undefined when stopped. */
export async function landGreen(io: GreenIo): Promise<Obj | undefined> {
  const c = await context(io);
  const { q, link, git, m, base, old, head, branch, remote, client } = c;
  const { seen, moved, finished } = c;
  const first = await seen();
  if (first.kind === "landed") return finished(first.base);
  if (first.kind === "moved") return moved(first.base);
  await publish(c);

  const pr = await pullFor(client, branch, base, q);
  await io.report({
    action: "github_waiting",
    pr_number: pr.number,
    pr_url: pr.url,
    branch,
    branch_url: `${link.link}/tree/${branch}`,
  });
  io.say(`${field(q, "name")}: waiting for the checks of ${head.slice(0, 12)} on ${pr.url}`);
  if (io.env.var("HMU_QUEUE_ENDS_AFTER_WAIT") !== undefined)
    throw fail("client.test", "ended while waiting for checks");

  let required: string[] | undefined;
  let errors = 0;
  const actions = actionsGithub(client, `${link.owner}/${link.name}`);
  const pollMs = Number(io.env.var("HMU_QUEUE_POLL_MS")) || POLL_MS;
  for (;;) {
    if (await io.renew()) return undefined;
    const now = await seen();
    if (now.kind === "landed") return finished(now.base);
    if (now.kind === "moved") return moved(now.base);
    try {
      required ??= (await client.branchRules(base)).requiredChecks;
      const st = await client.checkState(head, required);
      errors = 0;
      if (st.state === "red") {
        // The first red of a commit: only its failed jobs are rerun, once, and the wait goes on.
        // No record, but GitHub shows attempt 2: the rerun was asked before (the record was lost).
        const prior = await recoverRerun(actions, io.state, head);
        const rec = prior ?? (await startRerun(actions, io.state, head));
        // Failed again after the finished rerun (or nothing to rerun): the Ticket returns.
        let how: "asked" | "waiting" | "settled" = "settled";
        if (rec !== undefined)
          how = prior === undefined ? "asked" : await rerunProgress(actions, io.state, rec);
        if (how === "settled") {
          const why = `GitHub check${st.failing.length === 1 ? "" : "s"} failed on ${head.slice(0, 12)}: ${st.failing.join(", ")}`;
          return { action: "github_returned", reason: "checks", why: line(why, 600) };
        }
        if (how === "asked") {
          io.say(
            `${field(q, "name")}: ${st.failing.join(", ")} failed on ${head.slice(0, 12)}; rerunning only the failed jobs once`,
          );
          if (io.env.var("HMU_QUEUE_ENDS_AFTER_RERUN") !== undefined)
            throw fail("client.test", "ended after the rerun");
        }
      } else if (st.state === "green") {
        // Green after the one rerun: what failed first is flaky, and the Ticket stays where it is.
        await flaky(io, actions, q, pr.url, head);
        break;
      }
    } catch (e) {
      if (!(e instanceof GithubError) || !transient(e)) throw noWord((e as Error).message);
      if (++errors > MAX_ERRORS) throw noWord(`GitHub did not answer: ${e.message}`);
      io.say(`${field(q, "name")}: GitHub gave no answer (${line(e.message, 200)}); asking again`);
    }
    const waited = await Promise.race([
      io.env.sleep(pollMs).then(() => false),
      io.stopped.then(() => true),
    ]);
    if (waited) return undefined;
  }

  // Green: the same commit moves the base by fast-forward, only from the base it was built on.
  if (await io.renew()) return undefined;
  const last = await seen();
  if (last.kind === "landed") return finished(last.base);
  if (last.kind === "moved") return moved(last.base);
  const pushed = await updateBase(git, m, remote, base, old, head);
  // No credentials: the push is not run again, and nothing else asks the remote in this pass.
  if (pushed?.credentials) throw noWord(pushed.why);
  let after: Seen;
  try {
    after = await seen();
  } catch (e) {
    throw noWord(
      pushed === undefined
        ? (e as Error).message
        : `${pushed.why} Read-back: ${(e as Error).message}`,
    );
  }
  if (after.kind === "landed") return finished(after.base);
  if (after.kind === "moved") return moved(after.base);
  if (pushed?.refused) return { action: "refused", base: old, why: pushed.why };
  throw noWord(pushed?.why ?? "The remote still holds the expected old SHA.");
}

/**
 * The commit's checks are green. When its failed jobs were rerun first, the
 * tests that failed are reported flaky, once: the record on this machine says
 * so, and a report that did not get through is made again by the next pass.
 */
async function flaky(
  io: GreenIo,
  actions: GithubActions,
  q: Obj,
  prUrl: string,
  head: string,
): Promise<void> {
  // A lost record is rebuilt from GitHub's run attempt; the rerun is never asked again.
  const rec = await recoverRerun(actions, io.state, head);
  if (rec === undefined || rec.sent >= rec.tests.length) return;
  for (const tests of batchesOfFlakyChecks(rec)) {
    try {
      await io.flaky({
        repo: field(at(q, "repo"), "name"),
        ticket: field(q, "name"),
        pr_url: prUrl,
        tests,
      });
    } catch (e) {
      throw noWord(`The flaky tests could not be reported: ${(e as Error).message}`);
    }
    rec.sent += tests.length;
    keepRerun(io.state, rec);
  }
  io.say(
    `${field(q, "name")}: passed on the rerun; flaky: ${rec.tests.map((t) => t.name).join(", ")}`,
  );
}

/** The open PR of `branch`, or the one opened now; never two. */
export async function pullFor(
  client: Github,
  branch: string,
  base: string,
  q: Obj,
): Promise<PullRequest> {
  try {
    const open = await client.findOpenPull(branch);
    if (open !== undefined) return open;
  } catch (e) {
    throw noWord((e as Error).message);
  }
  try {
    return await client.openPull({
      head: branch,
      base,
      title: line(field(q, "title"), 200),
      body: pullBody(q),
    });
  } catch (e) {
    // Another attempt opened it between the look and the open: that one is the PR.
    const again = await client.findOpenPull(branch).catch(() => undefined);
    if (again !== undefined) return again;
    throw noWord((e as Error).message);
  }
}
