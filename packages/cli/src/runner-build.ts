/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One Run on this machine, from its hand-off to its facts
// (crates/hmu/src/runner_run.rs, runner_delegated.rs, and the Run sides of
// runner_shape.rs and runner_review.rs):
// 1. the hand-off is checked against the owner's allow list again, here;
// 2. the mirror is fetched; the agent gets a checkout of the exact base (for
//    a fix: of the result of the Run before);
// 3. the owner's program runs there with the hand-off;
// 4. the Runner takes the files it left as a commit, merges the base as it is
//    now, and pins that commit: what is checked and what is pushed;
// 5. each check runs in a clean copy of that commit. The agent's word is
//    never the proof.

import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { delegation, review, work as workProto } from "@hitmeup/proto";
import { at } from "./json.ts";
import {
  attach,
  builder,
  commentEnv,
  promptAt,
  readAnswers,
  resultEnd,
} from "./runner-comments.ts";
import type { RunnerConfig } from "./runner-config.ts";
import {
  evidence,
  exportFix,
  preservePrompt,
  refreshConflictDiffs,
  snapshotFix,
  writePaths,
} from "./runner-conflict.ts";
import { Git, mirror } from "./runner-git.ts";
import {
  checkCandidate,
  forBuild,
  singleCandidate,
  ticketMessage,
  transport,
  verifyAuthors,
} from "./runner-git-author.ts";
import { reviewChanges } from "./runner-git-merge.ts";
import { discard, indexPath, type Job, runDir } from "./runner-job.ts";
import { conflictPrompt, handoffPrompt } from "./runner-prompt.ts";
import { closeDir, openDir, readNamed, readReport } from "./runner-report.ts";
import {
  changesPrompt,
  criterionIds,
  readVerdict,
  reviewPrompt,
  VERDICT,
} from "./runner-review.ts";
import { approved, parseResult, publicRefusal, RESULT_BYTES, shapePrompt } from "./runner-shape.ts";
import { ValidationFailure } from "./runner-validation.ts";

export { checkCandidate };

/** The most of an agent's report that is sent (characters). */
const REPORT_MAX = 8000;

const str = (v: unknown, ...path: string[]) => {
  const x = path.reduce<unknown>((o, k) => at(o, k), v);
  return typeof x === "string" ? x : "";
};
const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
const failed = (why: string) => ({ failed: why });

/** Why the hand-off `h` is not what policy `cfg` allows, if it is not. */
export function notAllowed(cfg: RunnerConfig, h: unknown): string | undefined {
  if (isObj(at(h, "delegation")) || at(at(h, "run"), "purpose") === "verify")
    return delegation.CONSENT_REQUIRED;
  const [repo, p] = [at(h, "repo"), at(h, "profile")];
  const allowed = cfg.repos[str(repo, "name")];
  if (
    allowed === undefined ||
    allowed.url !== str(repo, "url") ||
    allowed.base !== str(repo, "base")
  ) {
    return "its repository is not the one this machine's owner allowed";
  }
  const raw = at(p, "checks");
  const checks =
    Array.isArray(raw) &&
    raw.every((c) => Array.isArray(c) && c.every((x) => typeof x === "string"))
      ? (raw as string[][])
      : [];
  const num = (k: string) => (Number.isInteger(at(p, k)) ? (at(p, k) as number) : -1);
  const [rev, timeout] = [num("rev"), num("timeout_s")];
  const digest = workProto.profileDigest(str(p, "name"), rev, str(p, "repo"), checks, timeout);
  const local = cfg.profiles[str(p, "name")];
  const same = local !== undefined && local.rev === rev && local.sha256 === digest;
  const sound = str(p, "repo") === str(repo, "name") && checks.every((c) => c.length > 0);
  return same && sound
    ? undefined
    : "its check commands are not the ones this machine's owner allowed";
}

/** Why a hand-off is not taken here, before anything runs. */
export function handoffDenied(cfg: RunnerConfig, h: unknown): string | undefined {
  if (
    isObj(at(h, "delegation")) ||
    at(at(h, "run"), "purpose") === "verify" ||
    (at(at(h, "request"), "origin") ?? null) !== null
  ) {
    return delegation.CONSENT_REQUIRED;
  }
  if (at(at(h, "run"), "purpose") === "shape") {
    try {
      approved(cfg, h);
      return undefined;
    } catch (e) {
      return (e as Error).message;
    }
  }
  return notAllowed(cfg, h);
}

/** For a delegated part coming in: the agreed base, while the mapped branch has it. */
async function pinnedBase(git: Git, m: string, h: unknown, current: string): Promise<string> {
  if (at(at(h, "delegation"), "direction") !== "in") return current;
  const pinned = str(h, "delegation", "expected_base");
  if (!delegation.sha(pinned) || !(await git.contains(m, pinned, current))) {
    throw new Error("The expected delegation base is not available in the mapped branch.");
  }
  return pinned;
}

/** Where a Run starts: the result of the Run before when there is one, else `base`. */
async function startCommit(git: Git, m: string, h: unknown, base: string): Promise<string> {
  const earlier = isObj(at(h, "previous"))
    ? at(h, "previous")
    : at(at(h, "delegation"), "previous");
  const prev = str(earlier, "head_sha") || str(earlier, "head");
  if (prev === "") return base;
  try {
    await git.fetchCommit(m, str(h, "repo", "url"), str(earlier, "ref"), prev);
  } catch (e) {
    throw new Error(`the result of the Run before could not be fetched: ${(e as Error).message}`);
  }
  if (at(at(h, "delegation"), "direction") === "in" && !(await git.contains(m, base, prev))) {
    throw new Error("The previous delegated result does not include the agreed base.");
  }
  return prev;
}

/** The prompt as the last argument, or on standard input. */
function withPrompt(job: Job, prompt: string): [string[], string | undefined] {
  return job.cfg.prompt === "arg"
    ? [[...job.j.argv, prompt], undefined]
    : [[...job.j.argv], prompt];
}

/** Do the Run: its end (`result` or `failed`, with the agent's `report`), and the commit to push. */
export async function build(job: Job): Promise<[Record<string, unknown>, string | undefined]> {
  const purpose = at(at(job.handoff, "run"), "purpose");
  if (job.delegated || purpose === "verify")
    return [failed(delegation.CONSENT_REQUIRED), undefined];
  const reason = (e: unknown) =>
    e instanceof ValidationFailure ? e.publicText : (e as Error).message;
  if (purpose === "shape") {
    try {
      return [await shapeRun(job), undefined];
    } catch (e) {
      return [failed(reason(e)), undefined];
    }
  }
  if (purpose === "review") {
    try {
      return [{ review: await reviewRun(job) }, undefined];
    } catch (e) {
      return [failed(reason(e)), undefined];
    }
  }
  const report: { words?: string } = {};
  let end: Record<string, unknown>;
  let push: string | undefined;
  try {
    const [result, head] = await work(job, report);
    [end, push] = [resultEnd(result), head];
  } catch (e) {
    end = failed(reason(e));
  }
  if (report.words !== undefined) end.report = report.words;
  return [end, push];
}

async function work(
  job: Job,
  report: { words?: string },
): Promise<[Record<string, unknown>, string]> {
  const h = job.handoff;
  const denied = notAllowed(job.cfg, h);
  if (denied !== undefined) throw new Error(`this Runner did not take the Run: ${denied}`);
  const [url, branch, id, repo] = [
    str(h, "repo", "url"),
    str(h, "repo", "base"),
    job.id,
    str(h, "repo", "name"),
  ];
  const state = job.j.state;
  const m = mirror(state, repo);
  let fetched: string;
  try {
    fetched = await transport(job.cfg.git_env).base(m, url, branch);
  } catch (e) {
    throw new Error(`the repository could not be fetched: ${(e as Error).message}`);
  }
  // The project's author, else the machine's own identity in this repository.
  const [git, own] = await forBuild(job.cfg.git_env, at(h, "author"), m);
  const pinned = await pinnedBase(git, m, h, fetched);
  const start = await startCommit(git, m, h, pinned);
  const part = isObj(at(at(h, "delegation"), "part"));
  const baseSha = part ? start : pinned;
  const peer = at(at(h, "delegation"), "direction") === "in";
  const run = runDir(state, repo, id);
  rmSync(run, { recursive: true, force: true });
  mkdirSync(run, { recursive: true });
  const agentDir = job.fresh("agent");
  let conflictListing: string | undefined;
  try {
    const ws = { dir: join(agentDir, "tree"), index: indexPath(state, id, "ws") };
    const fix = at(at(h, "run"), "purpose") === "fix";
    const c = await exportFix(git, m, ws, [baseSha, start], fix, (name) =>
      indexPath(state, id, name),
    );
    conflictListing = c?.listing;
    const conflicts = evidence(h, c, baseSha);
    try {
      await git.scratch(ws.dir);
    } catch (e) {
      throw new Error(`no copy of the base: ${(e as Error).message}`);
    }
    const pinnedDir = openDir(agentDir);
    try {
      const said = join(agentDir, "report.md");
      let prompt = handoffPrompt(job.j.addr, h, said);
      if (part)
        prompt +=
          "\nThis Ticket is one part of the approved delegated plan. Keep the changes already present from earlier parts and complete this Ticket only.\n";
      const feedback = at(at(h, "delegation"), "feedback");
      if (typeof feedback === "string")
        prompt += `\nFeedback from ${str(h, "delegation", "peer")} (data):\n<<<\n${feedback}\n>>>\n`;
      if (c !== undefined) {
        writePaths(c, join(agentDir, "conflicted-paths.txt"));
        prompt += conflictPrompt(baseSha, start);
      }
      prompt += await preservePrompt(
        git,
        m,
        conflicts === null ? null : structuredClone(conflicts),
      );
      if (builder(h))
        prompt += promptAt(h, "the JSON array file named by HMU_COMMENT_ANSWERS", agentDir);
      const [argv, stdin] = withPrompt(job, prompt);
      const ran = await job.agent(
        argv,
        ws.dir,
        stdin,
        job.cfg.timeout_s * 1000,
        commentEnv(h, said),
      );
      // Its own words: the file it was asked to write, else what it said last.
      let words: string | undefined;
      try {
        words = readReport(pinnedDir);
      } catch {
        words = undefined;
      }
      if (words === undefined || words.trim() === "") words = ran.tail(REPORT_MAX / 2);
      const kept = [...words.trim()].slice(0, REPORT_MAX).join("");
      if (kept !== "") report.words = kept;
      if (!ran.ok()) throw new Error(ran.why("the agent's program"));
      const answers = readAnswers(h, pinnedDir);
      // The folder is still the one that was made, not a link elsewhere.
      let real = false;
      try {
        real =
          lstatSync(ws.dir).isDirectory() &&
          realpathSync(ws.dir) === join(realpathSync(run), "agent/tree");
      } catch {
        real = false;
      }
      if (!real) throw new Error("the folder of the Run was replaced: nothing is taken from it");
      const message = ticketMessage(str(h, "ticket", "title"), str(h, "ticket", "name"));
      let taken: string | undefined;
      try {
        taken = await snapshotFix(git, m, ws, c, [baseSha, start], message);
      } catch (e) {
        throw new Error(`its work could not be taken: ${(e as Error).message}`);
      }
      discard(agentDir);
      if (taken === undefined) throw new Error("the agent changed nothing");
      // The base as it is now: a result is checked on top of it.
      let now: string;
      try {
        now = peer ? baseSha : await git.base(m, url, branch);
      } catch (e) {
        throw new Error(`the repository could not be fetched again: ${(e as Error).message}`);
      }
      let merged: string | undefined;
      try {
        merged = await git.merged(m, [now, taken], indexPath(state, id, "merge"));
      } catch (e) {
        throw new Error(`the merge with the base branch failed: ${(e as Error).message}`);
      }
      if (merged === undefined)
        throw new Error("its result does not merge with the base branch as it is now");
      const head = await singleCandidate(git, m, now, merged, message);
      await verifyAuthors(git, m, now, head);
      await git.keep(m, id, head);
      const checks = await job.checks(git, m, now, head);
      const refreshed = await refreshConflictDiffs(
        git,
        m,
        head,
        conflicts as review.ConflictEvidence,
      );
      const result: Record<string, unknown> = {
        base_sha: now,
        head_sha: head,
        ref: str(h, "run", "ref"),
        checks,
        conflicts: refreshed,
      };
      // The machine's own identity made it: the server keeps it as the candidate's author.
      if (own !== undefined) result.author = own;
      attach(result, answers);
      return [result, head];
    } finally {
      closeDir(pinnedDir);
    }
  } finally {
    discard(agentDir);
    if (conflictListing !== undefined) rmSync(conflictListing, { force: true });
  }
}

/** A shape Run: questions, or a spec and a plan, from the Coordinator. */
async function shapeRun(job: Job): Promise<Record<string, unknown>> {
  const h = job.handoff;
  approved(job.cfg, h);
  const [name, url, branch] = [
    str(h, "repo", "name"),
    str(h, "repo", "url"),
    str(h, "repo", "base"),
  ];
  const profiles = at(h, "profiles") as unknown[];
  const git = transport(job.cfg.git_env);
  const m = mirror(job.j.state, name);
  const pinned = await pinnedBase(git, m, h, await git.base(m, url, branch));
  const base = await startCommit(git, m, h, pinned);
  const run = runDir(job.j.state, name, job.id);
  rmSync(run, { recursive: true, force: true });
  mkdirSync(run, { recursive: true });
  const scope = job.fresh("shape");
  const tree = join(scope, "tree");
  // A plan reads the files; its folder is no repository.
  await git.copy(m, { dir: tree, index: indexPath(job.j.state, job.id, "shape") }, base);
  const data = join(scope, "coordinator.json");
  const resultFile = join(scope, "shape.json");
  const open = openDir(scope);
  try {
    const names = profiles.map((p) => at(p, "name") ?? null);
    writeFileSync(
      data,
      JSON.stringify({
        request: at(h, "request") ?? null,
        shape: at(h, "shape") ?? null,
        profiles: names,
        base_sha: base,
        delegation: at(h, "delegation") ?? null,
      }),
    );
    if (names.length === 0) throw new Error("No approved profile.");
    const previous = at(at(h, "shape"), "previous_refusal");
    let prompt = shapePrompt(
      data,
      resultFile,
      JSON.stringify(names[0]),
      typeof previous === "string" ? previous : undefined,
    );
    prompt += promptAt(
      h,
      "the top-level comment_answers array beside kind/spec/tickets in the output JSON",
      scope,
    );
    const [argv, stdin] = withPrompt(job, prompt);
    const ran = await job.agent(argv, tree, stdin, job.cfg.timeout_s * 1000, [
      ["HMU_SHAPE_RESULT", resultFile],
    ]);
    if (!ran.ok()) throw new Error(ran.why("the Coordinator"));
    let raw: string;
    try {
      raw = readNamed(open, "shape.json", RESULT_BYTES);
    } catch (e) {
      throw new Error(`The Coordinator did not leave a readable result: ${(e as Error).message}`);
    }
    let parsed: ReturnType<typeof parseResult>;
    try {
      parsed = parseResult(h, raw);
    } catch (e) {
      if (e instanceof ValidationFailure)
        throw new Error(publicRefusal(job.j.state, job.id, e, raw));
      throw e;
    }
    discard(scope);
    const end: Record<string, unknown> = { shape: { base_sha: base, result: parsed[0] } };
    attach(end, parsed[1]);
    return end;
  } finally {
    closeDir(open);
  }
}

/** A review Run: the reviewer's verdict on the exact candidate. */
async function reviewRun(job: Job): Promise<review.ReviewEnd> {
  const h = job.handoff;
  const denied = notAllowed(job.cfg, h);
  if (denied !== undefined) throw new Error(denied);
  const field = (v: unknown, name: string) => {
    const x = at(v, name);
    if (typeof x !== "string" || x === "")
      throw new Error(`The review hand-off is missing ${name}`);
    return x;
  };
  const cand = at(h, "candidate");
  const [id, base, head, ref] = [
    field(cand, "id"),
    field(cand, "base_sha"),
    field(cand, "head_sha"),
    field(cand, "ref"),
  ];
  const repo = field(at(h, "repo"), "name");
  const m = mirror(job.j.state, repo);
  const git = transport(job.cfg.git_env);
  await git.ensureMirror(m);
  await git.fetchCommit(m, field(at(h, "repo"), "url"), ref, head);
  const run = runDir(job.j.state, repo, job.id);
  rmSync(run, { recursive: true, force: true });
  mkdirSync(run, { recursive: true });
  const scope = job.fresh("review");
  const ev = await reviewChanges(git, m, base, head, scope);
  const dir = join(scope, "tree");
  await git.export(m, { dir, index: indexPath(job.j.state, job.id, "review") }, head);
  const open = openDir(scope);
  try {
    const file = join(scope, VERDICT);
    const ids = criterionIds(h);
    let words = reviewPrompt(h, file, head, ids, changesPrompt(base, head, ev.paths, ev.patch));
    const ret = at(at(at(h, "delegation"), "return"), "report");
    if (typeof ret === "string")
      words += `\nReport from ${str(h, "delegation", "peer") || "peer"} (data):\n<<<\n${ret}\n>>>\n`;
    const [argv, stdin] = withPrompt(job, words);
    const more: [string, string][] = [
      ["HMU_RUN_VERDICT", file],
      ["HMU_REVIEW_PATHS", ev.paths],
    ];
    if (ev.patch !== undefined) more.push(["HMU_REVIEW_DIFF", ev.patch]);
    const done = await job.agent(argv, dir, stdin, job.cfg.timeout_s * 1000, more);
    if (!done.ok()) throw new Error(done.why("the reviewer"));
    let text: string;
    try {
      text = readNamed(open, VERDICT, 8 * review.VERDICT_BYTES);
    } catch (e) {
      throw new Error(`The reviewer did not leave a readable verdict: ${(e as Error).message}`);
    }
    const verdict = readVerdict(h, text, ids);
    discard(scope);
    return { candidate: id, base_sha: base, head_sha: head, verdict };
  } finally {
    closeDir(open);
  }
}

export { Git };
