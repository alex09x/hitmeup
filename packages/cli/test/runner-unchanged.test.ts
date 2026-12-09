/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fix Run that changes no code (runner-unchanged.ts): the marker file ends
// it "unchanged" with the candidate's head, without checks or a push; a
// marker with a changed tree, or on a build Run, fails; no marker and no
// change still fails; the fix prompt names the marker (fix Runs only).

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { build } from "../src/runner-build.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { Job } from "../src/runner-job.ts";
import { handoffPrompt } from "../src/runner-prompt.ts";
import { endedLine } from "../src/runner-settle.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-unch-"));
const never = new Promise<string>(() => {});
const OWNER = { name: "Test Owner", email: "owner@example.org" };

/** A bare origin with one commit on main: its path and that commit. */
async function origin(dir: string): Promise<[string, string]> {
  const g = new Git(["PATH", "HOME"], OWNER);
  const plain = async (cwd: string, list: string[]) =>
    Git.said(await g.run(cwd, undefined, list), list);
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await plain(seed, ["add", "--all"]);
  await plain(seed, ["commit", "--quiet", "-m", "first"]);
  const head = (await plain(seed, ["rev-parse", "HEAD"])).trim();
  await plain(dir, ["clone", "--quiet", "--bare", "--", seed, join(dir, "origin.git")]);
  return [join(dir, "origin.git"), head];
}

/** Run `script` (a shell command) as the agent of a Run of `purpose`; the end, the push and the checks run. */
async function run(purpose: string, script: string) {
  const d = tmp();
  const [url, head] = await origin(d);
  const checks = [["sh", "-c", "echo checked >&2; exit 9"]];
  const digest = work.profileDigest("web", 1, "web", checks, 60);
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: ["sh", "-c", script],
      repos: { web: { url, base: "main" } },
      profiles: { web: { rev: 1, sha256: digest } },
      git_env: ["PATH", "HOME"],
    }),
    "A",
    true,
  );
  const handoff = {
    run: { id: "R1", purpose, ref: "refs/heads/hmu/web-1/r1", fence: 1 },
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
    author: OWNER,
    ticket: { name: "web#1", title: "The page", text: "x", criteria: [], fix_round: 1 },
    request: { code: "web", title: "Site", text: "a site" },
    previous: purpose === "fix" ? { ref: "refs/heads/main", head_sha: head, run: "R0" } : null,
  };
  let ran = 0;
  const job = new Job({
    cfg,
    state: join(d, "state"),
    addr: "shop/builder",
    handoff,
    argv: cfg.command,
    managed: false,
    cancel: never,
  });
  const orig = job.checks.bind(job);
  job.checks = (...a: Parameters<typeof orig>) => {
    ran++;
    return orig(...a);
  };
  const [end, push] = await build(job);
  return { end, push, head, ran, handoff };
}

const MARK = 'echo unchanged > "$(dirname "$HMU_RUN_REPORT")/unchanged"';
const SAID = 'echo "a fuller report" > "$HMU_RUN_REPORT"';

describe("a fix Run that leaves the marker", () => {
  test("ends unchanged with the candidate's head and the report: no result, no push, no checks", async () => {
    const r = await run("fix", `${MARK}; ${SAID}`);
    expect(r.end).toEqual({ unchanged: { head_sha: r.head }, report: "a fuller report" });
    expect(r.end.result).toBeUndefined();
    expect(r.push).toBeUndefined();
    expect(r.ran).toBe(0);
  }, 30_000);

  test("fails when the tree changed", async () => {
    const r = await run("fix", `echo more > new.txt; ${MARK}; ${SAID}`);
    expect(r.end.failed).toBe("the agent wrote the unchanged marker but changed the files");
    expect(r.end.unchanged).toBeUndefined();
    expect(r.push).toBeUndefined();
  }, 30_000);

  test("fails on a build Run", async () => {
    const r = await run("build", `${MARK}; ${SAID}`);
    expect(r.end.failed).toBe("the unchanged marker is only for a fix Run");
    expect(r.end.unchanged).toBeUndefined();
    expect(r.push).toBeUndefined();
  }, 30_000);

  test("without the marker, a fix that changes nothing still fails", async () => {
    const r = await run("fix", SAID);
    expect(r.end).toEqual({ failed: "the agent changed nothing", report: "a fuller report" });
  }, 30_000);
});

describe("the fix prompt and the console line", () => {
  const h = (purpose: string) => ({
    run: { purpose },
    ticket: { name: "web#1", title: "T", fix_round: 1 },
    request: { code: "web", title: "S", text: "s" },
  });

  test("names the marker for a fix Run only", () => {
    const fix = handoffPrompt("a/b", h("fix"), "/run/report.md");
    expect(fix).toContain("/run/unchanged");
    expect(fix).toContain("only for a better report and no code has to change");
    expect(handoffPrompt("a/b", h("build"), "/run/report.md")).not.toContain("unchanged");
  });

  test("the console line says the end was unchanged", () => {
    const line = endedLine(
      "R1",
      "web#1",
      { unchanged: { head_sha: "a" } },
      undefined,
      "Ticket",
      "Review",
    );
    expect(line).toBe(
      "run R1 of web#1: ended with the code unchanged, the same candidate is sent back; the Ticket is in Review",
    );
  });
});
