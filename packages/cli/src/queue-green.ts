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
import { type Github, github, type PullRequest } from "./github.ts";
import { actionsGithub } from "./github-actions.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import {
  type CheckWait,
  checksReturned,
  checkWait,
  pushChecked,
  transient,
  waitChecks,
} from "./queue-checks.ts";
import { config, field, git_, noWord } from "./queue-job.ts";
import { pullBody } from "./queue-pr-body.ts";
import type { RunnerConfig } from "./runner-config.ts";
import type { Git } from "./runner-git.ts";
import { transport } from "./runner-git-author.ts";
import { landingRemote } from "./runner-git-folder.ts";
import { updateBase } from "./runner-git-merge.ts";
import { useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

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

export { transient };

export type Seen =
  | { kind: "open" }
  | { kind: "landed"; base: string }
  | { kind: "moved"; base: string };

/** An explicitly linked repository, or the GitHub origin of a direct landing. */
export function landingGithub(
  cfg: RunnerConfig,
  name: string,
  direct: boolean,
): GitHubRepo | undefined {
  const binding = cfg.repos[name];
  const link = parseGitHubRepo(binding?.github ?? "");
  if (link !== undefined || !direct || binding === undefined) return link;
  const url = binding.url.replace(
    /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)/i,
    "https://github.com/",
  );
  return url.startsWith("https://") ? parseGitHubRepo(url) : undefined;
}

/** What every GitHub landing starts from: the entry, the store, the client, the branch and what the base shows. */
export async function context(io: GreenIo, direct = false) {
  const q = withTicket(io.state, io.landing);
  const repo = at(q, "repo");
  const [url, base, name] = [field(repo, "url"), field(repo, "base"), field(repo, "name")];
  const link = landingGithub(io.cfg, name, direct);
  if (link === undefined)
    throw config("This project has no GitHub link, so a PR landing cannot run.");
  const git = transport(io.cfg.git_env);
  const m = await git_(useStore(git, io.cfg, io.state, name));
  const [old, head, ref] = [field(q, "old"), field(q, "head"), field(q, "staging_ref")];
  const ticketRef = ticketBranch(field(q, "name"));
  const branch = direct ? ticketRef.replace("hitmeup/", "hitmeup/direct/") : ticketRef;
  const remote = await landingRemote(git, m, url);
  const client = clientFor(io.env, link);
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
      if (!direct || (await git.remote(m, remote, `refs/heads/${branch}`)) !== undefined)
        await client.deleteBranch(branch);
    } catch (e) {
      io.say(`The branch ${branch} could not be deleted: ${(e as Error).message}`);
    }
    return direct
      ? { action: "observed", base: b, contains_head: true }
      : { action: "github_merged", base: b };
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
  await publishTo(c.git, c.m, c.remote, c.branch, c.head);
}

/** `head` goes to `branch` at `remote`; a branch that holds another commit is replaced under a lease. */
export async function publishTo(
  git: Git,
  m: string,
  remote: string,
  branch: string,
  head: string,
): Promise<void> {
  const spec = `refs/heads/${branch}`;
  const tip = await git_(git.remote(m, remote, spec));
  if (tip === head) return;
  const pushed = await git.pushWithLease(
    m,
    remote,
    `--force-with-lease=${spec}:${tip ?? ""}`,
    `${head}:${spec}`,
  );
  if (pushed !== undefined) throw noWord(pushed.why);
}

/** The GitHub client of the project's linked repository (the test addresses from the environment). */
export function clientFor(env: Env, link: GitHubRepo): Github {
  return github({
    repo: `${link.owner}/${link.name}`,
    ...(env.var("HMU_GITHUB_API") !== undefined
      ? { apiBase: env.var("HMU_GITHUB_API") as string }
      : {}),
    ...(env.var("HMU_GH") !== undefined ? { gh: env.var("HMU_GH") as string } : {}),
  });
}

/** Land a GitHub entry when its checks pass; the evidence to record, or undefined when stopped. */
export async function landGreen(io: GreenIo, direct = false): Promise<Obj | undefined> {
  const c = await context(io, direct);
  const { q, link, base, head, branch, client } = c;
  const { seen, moved, finished } = c;
  const first = await seen();
  if (first.kind === "landed") return finished(first.base);
  if (first.kind === "moved") return moved(first.base);
  const ticket = field(q, "name");
  let pr: PullRequest | undefined;
  if (direct) {
    if (at(q, "read_only") === true)
      throw config(String(at(q, "hold_reason") ?? "The landing waits for a person."));
  } else {
    await publish(c);
    pr = await pullFor(client, branch, base, q);
    await io.report({
      action: "github_waiting",
      pr_number: pr.number,
      pr_url: pr.url,
      branch,
      branch_url: `${link.link}/tree/${branch}`,
    });
    io.say(`${ticket}: waiting for the checks of ${head.slice(0, 12)} on ${pr.url}`);
    if (io.env.var("HMU_QUEUE_ENDS_AFTER_WAIT") !== undefined)
      throw fail("client.test", "ended while waiting for checks");
  }

  const actions = actionsGithub(client, `${link.owner}/${link.name}`);
  const of = {
    client,
    actions,
    base,
    head,
    ticket,
    repo: c.name,
    ...(pr === undefined
      ? {
          publishForChecks: async () => {
            await publish(c);
            io.say(`${ticket}: waiting for the required checks of ${head.slice(0, 12)}`);
          },
        }
      : { prUrl: pr.url }),
  };
  const poll = async (): Promise<Obj | "stopped" | undefined> => {
    if (await io.renew()) return "stopped";
    const now = await seen();
    if (now.kind === "landed") return finished(now.base);
    if (now.kind === "moved") return moved(now.base);
    return undefined;
  };
  const wait = checkWait(io);
  const check = (limit: CheckWait) => waitChecks(io, of, poll, limit);
  const firstCheck = await check(wait);
  const w =
    firstCheck.kind === "green"
      ? await pushChecked(io, ticket, wait, check, () => pushGreen(io, c, direct))
      : firstCheck;
  if (w.kind === "pushed") return w.value;
  if (w.kind === "stopped") return undefined;
  if (w.kind === "ended") return w.value;
  return checksReturned(w, head);
}

/** Renew before each push and reconcile its result before interpreting a refusal. */
async function pushGreen(
  io: GreenIo,
  c: Context,
  direct: boolean,
): Promise<{ value: Obj | undefined } | { expected: string[] }> {
  const { git, m, remote, base, old, head, seen, moved, finished } = c;
  const unknown = (why: string) => {
    if (!direct) throw noWord(why);
    return { value: { action: "unknown", why: line(why, 600) } };
  };
  if (await io.renew()) return { value: undefined };
  const last = await seen();
  if (last.kind === "landed") return { value: await finished(last.base) };
  if (last.kind === "moved") return { value: moved(last.base) };
  const pushed = await updateBase(git, m, remote, base, old, head);
  if (direct && io.env.var("HMU_QUEUE_ENDS_AFTER_PUSH") !== undefined)
    throw fail("client.test", "ended after the base update");
  // No credentials: the push is not run again, and nothing else asks the remote in this pass.
  if (pushed?.credentials) return unknown(pushed.why);
  let after: Seen;
  try {
    after = await seen();
  } catch (e) {
    return unknown(
      pushed === undefined
        ? (e as Error).message
        : `${pushed.why} Read-back: ${(e as Error).message}`,
    );
  }
  if (after.kind === "landed") return { value: await finished(after.base) };
  if (after.kind === "moved") return { value: moved(after.base) };
  if (pushed?.expectedChecks !== undefined) return { expected: pushed.expectedChecks };
  if (pushed?.refused) return { value: { action: "refused", base: old, why: pushed.why } };
  return unknown(pushed?.why ?? "The remote still holds the expected old SHA.");
}

/** The open PR of `branch`, or the one opened now with `text` (else the Ticket's own); never two. */
export async function pullFor(
  client: Github,
  branch: string,
  base: string,
  q: Obj,
  text?: { title: string; body: string },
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
      title: line(text?.title ?? field(q, "title"), 200),
      body: text?.body ?? pullBody(q),
    });
  } catch (e) {
    // Another attempt opened it between the look and the open: that one is the PR.
    const again = await client.findOpenPull(branch).catch(() => undefined);
    if (again !== undefined) return again;
    throw noWord((e as Error).message);
  }
}
