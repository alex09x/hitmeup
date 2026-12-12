/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the end of a group asks of GitHub besides the PR and its checks (no
// Rust counterpart): merge the group's PR, close an issue, and read why a
// check failed. Each is safe to repeat: a PR that is merged is not merged
// again, an issue that is closed stays closed.

import { type Github, GithubError } from "./github.ts";

const enc = encodeURIComponent;

interface MergedJson {
  sha?: string;
  merge_commit_sha?: string | null;
  merged?: boolean;
  head?: { sha?: string };
}

interface RunJson {
  name: string;
  status: string;
  conclusion: string | null;
  output?: { title?: string | null; summary?: string | null; text?: string | null };
}

const BAD = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
const NOTE_MAX = 6_000;
const DETAIL_MAX = 1_900;

/** Why GitHub refused a merge: behind its base, a conflict, or anything else. */
export type RefusalReason = "behind" | "conflict" | "other";

/** GitHub answered a merge with a refusal; the Queue reports it (merge_refused) instead of dropping it. */
export class MergeRefused extends GithubError {
  constructor(
    message: string,
    status: number,
    readonly reason: RefusalReason,
    readonly detail: string,
  ) {
    super(message, status);
    this.name = "MergeRefused";
  }
}

/** The kind of a refusal, from the PR's merge state and the words GitHub gave. */
export function classifyRefusal(
  state: { mergeable_state?: string; mergeable?: boolean | null },
  message: string,
): RefusalReason {
  const s = (state.mergeable_state ?? "").toLowerCase();
  if (s === "behind" || /required status check/i.test(message)) return "behind";
  if (s === "dirty" || state.mergeable === false || /conflict/i.test(message)) return "conflict";
  return "other";
}

export function groupGithub(g: Github, repo: string) {
  return {
    /**
     * Merge PR `number` into its base by a merge commit; the merge commit's
     * SHA. A PR that is merged already answers with its own merge commit, and
     * a PR that cannot be merged now is a MergeRefused with its reason (behind
     * its base, conflict, other); a failing GitHub is a plain error.
     */
    async mergePull(number: number, title: string, head: string): Promise<string> {
      // `sha` makes GitHub refuse (409) when the head is no longer the reviewed one.
      const r = await g.request(
        "PUT",
        `/repos/${repo}/pulls/${number}/merge`,
        { merge_method: "merge", commit_title: title.slice(0, 200), sha: head },
        [405, 409, 422],
      );
      const merged = (r.json as MergedJson | null)?.sha;
      if (r.status === 200 && typeof merged === "string") return merged;
      const now = await g.request("GET", `/repos/${repo}/pulls/${number}`);
      const p = now.json as (MergedJson & { mergeable_state?: string; mergeable?: boolean }) | null;
      if (p?.merged === true && typeof p.merge_commit_sha === "string") return p.merge_commit_sha;
      const said = (r.json as { message?: string } | null)?.message ?? "";
      const reason = classifyRefusal(p ?? {}, said);
      const detail = (said || `status ${r.status}`).slice(0, DETAIL_MAX);
      throw new MergeRefused(
        `GitHub did not merge PR #${number} (status ${r.status}, ${reason}): ${detail}`,
        r.status,
        reason,
        detail,
      );
    },

    /**
     * Bring the PR's head branch up to date with its base (GitHub merges the base
     * in, asynchronously: 202). "conflict": 422, the base does not merge cleanly;
     * "moved": the head is no longer `expected`. Anything else is an error.
     */
    async updateBranch(
      number: number,
      expected: string,
    ): Promise<{ result: "accepted" | "conflict" | "moved"; detail: string }> {
      const r = await g.request(
        "PUT",
        `/repos/${repo}/pulls/${number}/update-branch`,
        { expected_head_sha: expected },
        [422],
      );
      const said = (r.json as { message?: string } | null)?.message ?? "";
      const detail = said.slice(0, DETAIL_MAX);
      if (r.status !== 422) return { result: "accepted", detail };
      if (/expected head sha|head branch was modified/i.test(said))
        return { result: "moved", detail };
      return { result: "conflict", detail };
    },

    /** The head commit of PR `number`, which is merged: the commit that was merged. */
    async mergedHead(number: number): Promise<string> {
      const now = await g.request("GET", `/repos/${repo}/pulls/${number}`);
      const p = now.json as MergedJson | null;
      if (p?.merged === true && typeof p.head?.sha === "string") return p.head.sha;
      throw new GithubError(`PR #${number} shows no merged head.`);
    },

    /** The merge commit of PR `number`, which is merged. */
    async mergedSha(number: number): Promise<string> {
      const now = await g.request("GET", `/repos/${repo}/pulls/${number}`);
      const p = now.json as MergedJson | null;
      if (p?.merged === true && typeof p.merge_commit_sha === "string") return p.merge_commit_sha;
      throw new GithubError(`PR #${number} shows no merge commit.`);
    },

    /** Close issue `number` as completed; an issue that is closed already is left as it is. */
    async closeIssue(number: number): Promise<void> {
      await g.request("PATCH", `/repos/${repo}/issues/${number}`, {
        state: "closed",
        state_reason: "completed",
      });
    },

    /** The output of the failing check runs of `sha`: what the paths in it can be matched against. */
    async failureNotes(sha: string): Promise<string> {
      const r = await g.request(
        "GET",
        `/repos/${repo}/commits/${enc(sha)}/check-runs?per_page=100`,
      );
      const list = (r.json as { check_runs?: RunJson[] } | null)?.check_runs ?? [];
      const out: string[] = [];
      for (const c of list) {
        if (c.status !== "completed" || !BAD.has(c.conclusion ?? "")) continue;
        const o = c.output ?? {};
        out.push([c.name, o.title, o.summary, o.text].filter((x) => x).join("\n"));
      }
      return out.join("\n\n").slice(0, NOTE_MAX);
    },
  };
}
