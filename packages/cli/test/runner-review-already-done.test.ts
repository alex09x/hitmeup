/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The review Run of an already-done candidate, against real Git: the prompt
// carries the evidence and the instruction to check it on the head of main, with
// no diff; the end carries the main head the Runner fetched as base and head
// (the candidate's own head when main has not moved, the newer head when it
// has), and the agent's verdict as it gave it.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { Job } from "../src/runner-job.ts";
import { reviewRun } from "../src/runner-purpose.ts";
import { alreadyDonePrompt } from "../src/runner-review-done.ts";

const never = new Promise<string>(() => {});
const OWNER = { name: "Test Owner", email: "owner@example.org" };
const EVIDENCE = "page.txt line 1 names the owner; see test/page.test.ts <b>x</b>";
const VERDICT = '{"criteria":[{"id":"c1","outcome":"not_met","reason":"Nothing names it."}]}';
const checks = [["sh", "-c", "exit 0"]];
const digest = work.profileDigest("web", 1, "web", checks, 60);
const root = mkdtempSync(join(tmpdir(), "hmu-review-done-"));
let n = 0;

const git = async (cwd: string, list: string[]) => {
  const g = new Git(["PATH", "HOME"], OWNER);
  return Git.said(await g.run(cwd, undefined, list), list).trim();
};

async function commit(seed: string, file: string, text: string) {
  writeFileSync(join(seed, file), text);
  await git(seed, ["add", "--all"]);
  await git(seed, ["commit", "--quiet", "-m", `write ${file}`]);
  return git(seed, ["rev-parse", "HEAD"]);
}

/** A bare repository whose main is at `head`; `newer`: main then moved on to `later`. */
async function world(newer: boolean) {
  const dir = join(root, `w${++n}`);
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await git(seed, ["init", "--quiet", "-b", "main"]);
  const head = await commit(seed, "page.txt", "owner\n");
  const url = join(dir, "origin.git");
  await git(dir, ["init", "--quiet", "--bare", url]);
  const later = newer ? await commit(seed, "more.txt", "more\n") : head;
  await git(seed, ["push", "--quiet", url, "main:refs/heads/main"]);
  return { dir, url, head, later };
}

const reviewer = (out: string) => [
  "sh",
  "-c",
  `mkdir -p "${out}"; printf '%s' "$0" > "${out}/prompt.txt"; printf '%s' "$HMU_REVIEW_DIFF" > "${out}/diff"; ` +
    `ls > "${out}/files"; printf '%s' '${VERDICT}' > "$HMU_RUN_VERDICT"`,
];

function handoff(w: { url: string; head: string }) {
  return {
    run: { id: `R-done-${n}`, purpose: "review", ref: "refs/heads/hmu/x", fence: 1 },
    repo: { name: "web", url: w.url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
    author: OWNER,
    ticket: { title: "The page", text: "x", criteria: [{ id: "c1", text: "it names the owner" }] },
    request: { code: "site", title: "Site", text: "a site" },
    candidate: {
      id: "C1",
      base_sha: w.head,
      head_sha: w.head,
      ref: null,
      checks: [],
      already_done: { head_sha: w.head, evidence: EVIDENCE },
    },
    previous: null,
  };
}

function job(w: { dir: string; url: string; head: string }, out: string): Job {
  const argv = reviewer(out);
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: argv,
      repos: { web: { url: w.url, base: "main" } },
      profiles: { web: { rev: 1, sha256: digest } },
      git_env: ["PATH", "HOME"],
    }),
    "A",
    true,
  );
  return new Job({
    cfg,
    state: join(w.dir, `state-${Math.random().toString(36).slice(2)}`),
    addr: "shop/reviewer",
    handoff: handoff(w),
    argv,
    managed: false,
    cancel: never,
  } as ConstructorParameters<typeof Job>[0]);
}

const seen = (out: string, f: string) => readFileSync(join(out, f), "utf8");

test("the prompt gives the evidence and says to check it on the head of main, with no diff", async () => {
  const w = await world(false);
  const out = join(w.dir, "out");
  await reviewRun(job(w, out));
  const p = seen(out, "prompt.txt");
  expect(p).toContain("already done on the head of main");
  expect(p).toContain(`commit ${w.head}`);
  expect(p).toContain("page.txt line 1 names the owner");
  // The evidence is fenced data: it cannot close the fence.
  expect(p).not.toContain("<b>x</b>");
  expect(p).toContain("not_met");
  expect(p).not.toContain("Read the complete patch");
  expect(p).not.toContain("The change is the candidate's own change");
  expect(p).not.toContain("Runner check evidence");
  expect(seen(out, "diff")).toBe("");
});

test("when main equals the candidate head, the end carries it as base and head", async () => {
  const w = await world(false);
  const end = await reviewRun(job(w, join(w.dir, "out")));
  expect([end.candidate, end.base_sha, end.head_sha]).toEqual(["C1", w.head, w.head]);
  expect(end.verdict.criteria[0]?.outcome).toBe("not_met");
  expect(end.verdict.criteria[0]?.reason).toBe("Nothing names it.");
});

test("when main is newer, the claim is checked on it and the end carries it as base and head", async () => {
  const w = await world(true);
  expect(w.later).not.toBe(w.head);
  const out = join(w.dir, "out");
  const end = await reviewRun(job(w, out));
  expect([end.base_sha, end.head_sha]).toEqual([w.later, w.later]);
  expect(end.verdict.criteria[0]?.outcome).toBe("not_met");
  expect(seen(out, "prompt.txt")).toContain(`commit ${w.later}`);
  // The checkout is the newer head of main.
  expect(seen(out, "files")).toContain("more.txt");
});

test("the prompt builder names the head it was given", () => {
  const w = { url: "u", head: "a".repeat(40) };
  const p = alreadyDonePrompt(handoff(w), "/v.json", "b".repeat(40), ["c1"]);
  expect(p).toContain(`commit ${"b".repeat(40)}`);
  expect(p).toContain("Write a JSON verdict to /v.json");
});
