/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The issue poller (no Rust counterpart). For each linked repository whose
// issue intake is on and whose project's poll interval has passed, the machine that has the gh login reads
// the open issues (pull requests are dropped by the github client) and hands
// them all in one batch call; the server makes one Request per project,
// repository and issue number and records the new ones as one batch: the same
// issue handed in again, or after a restart, makes no second Request. The ETag of the last poll is kept per repository in the
// worker's state, so an unchanged list costs no rate limit; it is kept only
// once every issue of the poll was handed in. With intake off nothing is read
// and the kept ETag is dropped, so switching it on again takes the issues
// that are open then. A failure of one repository does not stop the others.

import { type Client, files, segment } from "@hitmeup/client";
import { TEXT_MAX } from "@hitmeup/proto";
import { z } from "zod";
import { github } from "./github.ts";
import { persist, stateDir } from "./worker-state.ts";

/**
 * How often the worker looks at whether a repository is due (ms): the least
 * poll interval a project can set is 60 s, so a due repository waits at most
 * this much beyond its interval.
 */
export const ISSUES_CHECK_MS = 60_000;

const FILE = "issues.json";

const State = z.record(
  z.string(),
  z.object({ github: z.string(), etag: z.string().optional(), at: z.number().optional() }),
);
type State = z.infer<typeof State>;

function load(config: string): State {
  try {
    const raw = files.loadJson(stateDir(config), FILE);
    const r = State.safeParse(raw);
    return r.success ? r.data : {};
  } catch {
    return {};
  }
}

/** A linked repository whose issue intake is on, as the server lists it. */
export interface IssueRepo {
  project: string;
  project_id: string;
  repo: string;
  github: string;
  /** The project's effective poll interval (s); none: every refresh. */
  poll_interval_s?: number | undefined;
}

const Listed = z.object({
  items: z.array(
    z.object({
      project: z.string(),
      project_id: z.string(),
      repo: z.string(),
      github: z.string(),
      poll_interval_s: z.number().positive().optional(),
    }),
  ),
});

/** The repositories with intake on in the projects this machine's account administers, team or not. */
export async function issueRepos(c: Client): Promise<IssueRepo[]> {
  const r = Listed.safeParse(await c.call("GET", "/v1/worker/issue-repos"));
  if (!r.success) throw new Error("Invalid issue repositories reply.");
  return r.data.items;
}

/** The server's answer to a batch: the issues it took and the ones it refused. */
const Handed = z.object({
  items: z.array(z.object({ number: z.number() })),
  failed: z.array(z.object({ number: z.number(), error: z.string() })).default([]),
});

/** The `owner/name` of a GitHub link of a repository, when it has one. */
function slug(link: string | null | undefined): string | undefined {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)$/i.exec(link ?? "");
  return m === null ? undefined : `${m[1]}/${m[2]}`;
}

/**
 * The issue text cut so that the server accepts it: a long title is joined
 * with the text there, and the two together must stay within TEXT_MAX.
 */
function fit(title: string, body: string, url: string): string {
  const room = TEXT_MAX - [...title.trim()].length - 2;
  const chars = [...body];
  if (chars.length <= room) return body;
  const notice = `\nIssue text was cut. Full issue: ${url}`;
  return `${chars.slice(0, Math.max(0, room - [...notice].length)).join("")}${notice}`;
}

/** Whether `g` is due: never read, or its project's interval has passed since the last read. */
export function due(g: IssueRepo, lastAt: number | undefined, now: number): boolean {
  if (g.poll_interval_s === undefined || lastAt === undefined) return true;
  return now - lastAt >= g.poll_interval_s * 1000;
}

/**
 * Read the issues of every listed repository (its intake is on) that is due
 * by its project's poll interval, and hand them in; how many issues were
 * handed in (new or not). `say` reports a failure of one repository.
 */
export async function pollIssues(
  c: Client,
  config: string,
  listed: IssueRepo[],
  env: (name: string) => string | undefined,
  say: (line: string) => void,
  clock: () => number = Date.now,
): Promise<number> {
  const state = load(config);
  const next: State = {};
  let handed = 0;
  const seen = new Set<string>();
  for (const g of listed) {
    const key = `${g.project_id}/${g.repo}`;
    const repo = slug(g.github);
    if (seen.has(key)) continue;
    seen.add(key);
    // Not listed (intake off) or no GitHub link: nothing is read, and nothing is kept.
    if (repo === undefined) continue;
    const kept = state[key]?.github === repo ? state[key] : undefined;
    const before = kept?.etag;
    const now = clock();
    // Read lately: nothing is read, and the state stays as it was.
    if (kept !== undefined && !due(g, kept.at, now)) {
      next[key] = kept;
      continue;
    }
    try {
      const api = env("HMU_GITHUB_API");
      const gh = env("HMU_GH");
      const poll = await github({
        repo,
        ...(api !== undefined ? { apiBase: api } : {}),
        ...(gh !== undefined ? { gh } : {}),
      }).issues(before === undefined ? {} : { etag: before });
      if (poll.notModified) {
        next[key] = { github: repo, ...(before !== undefined ? { etag: before } : {}), at: now };
        continue;
      }
      // Everything new of this poll goes in one call, which makes one batch. The server
      // refuses an issue on its own without holding back the others, and names it.
      if (poll.issues.length > 0) {
        const r = Handed.safeParse(
          await c.call(
            "POST",
            `/v1/worker/projects/${segment(g.project_id)}/repos/${segment(g.repo)}/issues/batch`,
            {
              body: {
                issues: poll.issues.map((i) => ({
                  number: i.number,
                  title: i.title,
                  text: fit(i.title, i.body, i.url),
                  url: i.url,
                  author: i.author,
                })),
              },
            },
          ),
        );
        if (!r.success) throw new Error("Invalid issue batch reply.");
        handed += r.data.items.length;
        const f = r.data.failed[0];
        if (f !== undefined) throw new Error(`issue #${f.number}: ${f.error}`);
      }
      next[key] = {
        github: repo,
        ...(poll.etag !== undefined ? { etag: poll.etag } : {}),
        at: now,
      };
    } catch (e) {
      // The attempt counts toward the interval; the old etag stays, so the
      // issues that were not handed in are read again at the next due time.
      next[key] = {
        github: repo,
        ...(before !== undefined ? { etag: before } : {}),
        at: now,
      };
      say(`issues of ${g.project}/${g.repo} not read: ${(e as Error).message}`);
    }
  }
  if (JSON.stringify(next) !== JSON.stringify(state)) persist(config, FILE, JSON.stringify(next));
  return handed;
}
