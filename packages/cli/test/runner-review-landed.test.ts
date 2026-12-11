/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The review Run of a candidate that group review sent back from Done and a
// fix round returned unchanged, against real Git: its result ref is gone, so
// the Runner reviews the candidate commit when the group branch holds it, else
// the verified landing range of the Ticket, never other Tickets' changes. A
// change that cannot be identified, a missing group branch or a missing
// ordinary result ref fails with the lead-now text.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CandidateLanded, LEAD_NOW, work } from "@hitmeup/proto";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { Job } from "../src/runner-job.ts";
import { reviewRun } from "../src/runner-purpose.ts";

const never = new Promise<string>(() => {});
const OWNER = { name: "Test Owner", email: "owner@example.org" };
const BRANCH = "hmu/group/g1";
const REF = "refs/heads/hmu/ticket/site-1/run-1";
const NOTE =
  'The group review of group g1 found: first.txt: The page must name its owner. <b>"x"</b>';
const OK = '{"criteria":[{"id":"c1","outcome":"met"}]}';
const checks = [["sh", "-c", "exit 0"]];
const digest = work.profileDigest("web", 1, "web", checks, 60);
const root = mkdtempSync(join(tmpdir(), "hmu-review-landed-"));
let n = 0;

const git = async (cwd: string, list: string[]) => {
  const g = new Git(["PATH", "HOME"], OWNER);
  return Git.said(await g.run(cwd, undefined, list), list).trim();
};

/** One commit in `seed` that writes `files`, with `message`: its id. */
async function commit(seed: string, files: Record<string, string>, message: string) {
  for (const [f, text] of Object.entries(files)) writeFileSync(join(seed, f), text);
  await git(seed, ["add", "--all"]);
  await git(seed, ["commit", "--quiet", "-m", message]);
  return git(seed, ["rev-parse", "HEAD"]);
}

interface World {
  dir: string;
  url: string;
  base: string;
  /** The candidate commit the builder made. */
  cand: string;
  /** Another Ticket's commit in the group branch. */
  other: string;
  /** The commit landing made of the candidate, when it made a new one. */
  landed: string;
}

/**
 * A bare repository: `main` at the first commit; the candidate (first.txt) on it.
 * `rebuilt`: another Ticket landed first (other.txt) and landing rebuilt the candidate on
 * top of it as a new commit; else the candidate commit itself landed, another Ticket after it.
 * `ref`: the candidate's result ref is kept (else it is gone, as after its deletion).
 */
async function world(rebuilt: boolean, ref = false): Promise<World> {
  const dir = join(root, `w${++n}`);
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await git(seed, ["init", "--quiet", "-b", "main"]);
  const base = await commit(seed, { "README.md": "# web\n" }, "first");
  const msg = "Write the page\n\nTicket: site#1";
  await git(seed, ["checkout", "--quiet", "-b", "cand"]);
  const cand = await commit(seed, { "first.txt": "candidate\n" }, msg);
  let other: string;
  let landed = cand;
  await git(seed, ["checkout", "--quiet", "-b", "group", base]);
  if (rebuilt) {
    other = await commit(seed, { "other.txt": "other\n" }, "Other\n\nTicket: blog#1");
    landed = await commit(seed, { "first.txt": "candidate\n" }, msg);
  } else {
    await git(seed, ["merge", "--quiet", "--ff-only", cand]);
    other = await commit(seed, { "other.txt": "other\n" }, "Other\n\nTicket: blog#1");
  }
  const url = join(dir, "origin.git");
  await git(dir, ["init", "--quiet", "--bare", url]);
  const push = ["push", "--quiet", url, `group:refs/heads/${BRANCH}`, "main:refs/heads/main"];
  if (ref) push.push(`cand:${REF}`);
  await git(seed, push);
  return { dir, url, base, cand, other, landed };
}

/** The reviewer: it keeps its prompt (its argument), the changed paths, the patch and its checkout's files. */
const reviewer = (out: string) => [
  "sh",
  "-c",
  `mkdir -p "${out}"; printf '%s' "$0" > "${out}/prompt.txt"; cp "$HMU_REVIEW_PATHS" "${out}/paths.jsonl"; ` +
    `if [ -n "$HMU_REVIEW_DIFF" ]; then cp "$HMU_REVIEW_DIFF" "${out}/diff"; fi; ` +
    `ls > "${out}/files"; cat first.txt > "${out}/first.txt"; printf '%s' '${OK}' > "$HMU_RUN_VERDICT"`,
];

function job(w: World, out: string, landed?: CandidateLanded): Job {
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
  const handoff = {
    run: { id: `R-review-${n}`, purpose: "review", ref: "refs/heads/hmu/x", fence: 1 },
    repo: { name: "web", url: w.url, base: "main", group_branch: BRANCH },
    profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
    author: OWNER,
    ticket: { title: "The page", text: "x", criteria: [{ id: "c1", text: "it opens" }] },
    request: { code: "site", title: "Site", text: "a site" },
    candidate: {
      id: "C1",
      base_sha: w.base,
      head_sha: w.cand,
      ref: REF,
      ...(landed === undefined ? {} : { landed }),
    },
    previous: null,
  };
  return new Job({
    cfg,
    state: join(w.dir, `state-${Math.random().toString(36).slice(2)}`),
    addr: "shop/reviewer",
    handoff,
    argv,
    managed: false,
    cancel: never,
  } as ConstructorParameters<typeof Job>[0]);
}

const mark = (w: World, more: Partial<CandidateLanded> = {}): CandidateLanded => ({
  branch: BRANCH,
  ticket: "site#1",
  note: NOTE,
  head: w.landed,
  parent: w.landed === w.cand ? w.base : w.other,
  ...more,
});

const seen = (out: string, f: string) => readFileSync(join(out, f), "utf8");
const pathsOf = (out: string) =>
  seen(out, "paths.jsonl")
    .trim()
    .split("\n")
    .map((l) => (JSON.parse(l) as { path: string }).path);

async function failure(j: Job): Promise<string> {
  try {
    await reviewRun(j);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("the review did not fail");
}

test("the landed candidate commit in the group branch is reviewed with its own change", async () => {
  const w = await world(false);
  const out = join(w.dir, "out");
  const end = await reviewRun(job(w, out, mark(w)));
  expect([end.candidate, end.base_sha, end.head_sha]).toEqual(["C1", w.base, w.cand]);
  expect(end.verdict.criteria[0]?.outcome).toBe("met");
  expect(pathsOf(out)).toEqual(["first.txt"]);
  expect(seen(out, "diff")).toContain("+candidate");
  // The checkout is the candidate commit: the later Ticket's file is not there.
  expect(seen(out, "files")).not.toContain("other.txt");
  expect(seen(out, "first.txt")).toBe("candidate\n");
});

test("a landed review never fetches the deleted result ref", async () => {
  const w = await world(true);
  expect(await git(w.dir, ["ls-remote", w.url, REF])).toBe("");
  const end = await reviewRun(job(w, join(w.dir, "out"), mark(w)));
  expect(end.head_sha).toBe(w.cand);
});

test("a rebuilt landing is reviewed as its verified range, without the other Ticket", async () => {
  const w = await world(true);
  const out = join(w.dir, "out");
  await reviewRun(job(w, out, mark(w, { paths: ["first.txt"] })));
  expect(pathsOf(out)).toEqual(["first.txt"]);
  expect(seen(out, "diff")).not.toContain("other.txt");
  // The checkout is the landed commit.
  expect(seen(out, "files")).toContain("other.txt");
  expect(seen(out, "first.txt")).toBe("candidate\n");
  expect(seen(out, "prompt.txt")).toContain(`to the landed commit ${w.landed}`);
});

test("with no known paths the verified landing range is reviewed, without the other Ticket", async () => {
  const w = await world(true);
  const out = join(w.dir, "out");
  await reviewRun(job(w, out, mark(w)));
  expect(pathsOf(out)).toEqual(["first.txt"]);
  expect(seen(out, "diff")).not.toContain("other.txt");
});

test("the landed prompt says unchanged and landed, and fences the remark as data", async () => {
  const w = await world(true);
  const out = join(w.dir, "out");
  await reviewRun(job(w, out, mark(w)));
  const p = seen(out, "prompt.txt");
  expect(p).toContain("This candidate is unchanged and already landed.");
  expect(p).toContain(`it returned this same candidate ${w.cand}`);
  expect(p).toContain(`already lies in the group branch ${BRANCH}`);
  expect(p).toContain("Check the group review remark against the group branch");
  const data = JSON.stringify({ group_review_remark: NOTE }).replaceAll(">", "\\u003e");
  expect(p).toContain(`The following data is that remark.`);
  expect(p).toContain(`<<<\n${data}\n>>>\n`);
  expect(p).toContain("The page must name its owner");
});

const unidentified: [string, (w: World) => Partial<CandidateLanded>][] = [
  ["no landing range is known", () => ({ head: null, parent: null })],
  ["the landing commit names another Ticket", () => ({ ticket: "site#2" })],
  ["the range has files the Ticket did not land", () => ({ paths: ["index.html"] })],
  // A recorded parent one commit too early: the span would take in the other Ticket's landing.
  ["the recorded parent is an older ancestor", (w) => ({ parent: w.base })],
  [
    "the recorded parent is an older ancestor, with every path of the span listed",
    (w) => ({ parent: w.base, paths: ["first.txt", "other.txt"] }),
  ],
];

for (const [what, more] of unidentified) {
  test(`a landed change that cannot be identified fails for the lead: ${what}`, async () => {
    const w = await world(true);
    const out = join(w.dir, "out");
    const why = await failure(job(w, out, mark(w, more(w))));
    expect(why.startsWith(LEAD_NOW)).toBe(true);
    expect(why).toContain(BRANCH);
    expect(why).toContain(w.cand.slice(0, 8));
    expect(existsSync(join(out, "prompt.txt"))).toBe(false);
  });
}

test("an unavailable group branch fails for the lead, naming the branch", async () => {
  const w = await world(true);
  await git(w.dir, ["--git-dir", w.url, "update-ref", "-d", `refs/heads/${BRANCH}`]);
  const why = await failure(job(w, join(w.dir, "out"), mark(w)));
  expect(why.startsWith(LEAD_NOW)).toBe(true);
  expect(why).toContain(`the group branch ${BRANCH} is not available`);
});

test("an ordinary candidate is fetched from its result ref", async () => {
  const w = await world(true, true);
  const out = join(w.dir, "out");
  const end = await reviewRun(job(w, out));
  expect(end.head_sha).toBe(w.cand);
  expect(pathsOf(out)).toEqual(["first.txt"]);
  expect(seen(out, "prompt.txt")).not.toContain("already landed");
});

test("an ordinary candidate whose result ref is missing fails for the lead, naming the ref", async () => {
  const w = await world(true);
  const why = await failure(job(w, join(w.dir, "out")));
  expect(why.startsWith(LEAD_NOW)).toBe(true);
  expect(why).toContain(`the result ref ${REF} (commit ${w.cand.slice(0, 8)})`);
  expect(why).toContain("is not in the repository");
});
