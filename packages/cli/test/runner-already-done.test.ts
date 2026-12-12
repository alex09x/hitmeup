/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run that finds its Ticket already on main (runner-already-done.ts):
// the marker with evidence and an unchanged tree ends it "already done" with
// the main head and the evidence, without checks or a push; no marker and no
// change still fails; a changed tree, empty or oversized evidence, a fix or
// review Run, or a marker that is no plain small file fails; the build prompt
// names the marker and the evidence; the console line says the end.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { checkAlreadyDone } from "../src/runner-already-done.ts";
import { build } from "../src/runner-build.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { Job } from "../src/runner-job.ts";
import { handoffPrompt } from "../src/runner-prompt.ts";
import { reviewRun } from "../src/runner-purpose.ts";
import { endedLine } from "../src/runner-settle.ts";
import { reviewJob, origin as reviewOrigin } from "./runner-review-support.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-done-"));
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

const MARKER = '"$(dirname "$HMU_RUN_REPORT")/already-done"';
const MARK = (text: string) => `printf '%s' '${text}' > ${MARKER}`;
const SAID = 'echo "the report" > "$HMU_RUN_REPORT"';
const PROOF = "src/page.ts line 3 has it; test page.test.ts checks it";

describe("a build Run that leaves the already-done marker", () => {
  test("ends already done with the main head and the evidence: no result, no push, no checks", async () => {
    const r = await run("build", `${MARK(PROOF)}; ${SAID}`);
    expect(r.end).toEqual({
      already_done: { head_sha: r.head, evidence: PROOF },
      report: "the report",
    });
    expect(r.end.result).toBeUndefined();
    expect(r.push).toBeUndefined();
    expect(r.ran).toBe(0);
  }, 30_000);

  test("without the marker, a build that changes nothing still fails", async () => {
    const r = await run("build", SAID);
    expect(r.end).toEqual({ failed: "the agent changed nothing", report: "the report" });
  }, 30_000);

  test("fails when the tree changed", async () => {
    const r = await run("build", `echo more > new.txt; ${MARK(PROOF)}; ${SAID}`);
    expect(r.end.failed).toBe("the agent wrote the already-done marker but changed the files");
    expect(r.end.already_done).toBeUndefined();
    expect(r.push).toBeUndefined();
  }, 30_000);

  test("fails with empty evidence", async () => {
    const r = await run("build", `${MARK("  ")}; ${SAID}`);
    expect(r.end.failed).toBe("the already-done marker has no evidence");
    expect(r.end.already_done).toBeUndefined();
  }, 30_000);

  test("fails with oversized evidence", async () => {
    const r = await run("build", `head -c 9000 /dev/zero | tr '\\0' x > ${MARKER}; ${SAID}`);
    expect(r.end.failed).toContain("longer than 8000 characters");
    expect(r.end.already_done).toBeUndefined();
  }, 30_000);

  test("fails when the marker is not a plain file", async () => {
    const r = await run("build", `ln -s /etc/hostname ${MARKER}; ${SAID}`);
    expect(r.end.failed).toBe("the marker file of an already-done build is not a plain small file");
    expect(r.end.already_done).toBeUndefined();
  }, 30_000);

  test("fails on a fix Run", async () => {
    const r = await run("fix", `${MARK(PROOF)}; ${SAID}`);
    expect(r.end.failed).toBe("the already-done marker is only for a build Run");
    expect(r.end.already_done).toBeUndefined();
    expect(r.push).toBeUndefined();
  }, 30_000);

  test("is refused for a review Run", () => {
    expect(() => checkAlreadyDone({ run: { purpose: "review" } }, PROOF)).toThrow(
      "only for a build Run",
    );
    expect(() => checkAlreadyDone({ run: { purpose: "build" } }, PROOF)).not.toThrow();
  });

  test("fails an actual review Run whose agent writes the marker beside its verdict", async () => {
    const d = tmp();
    const [url, base, head] = await reviewOrigin(d);
    const checks = [["sh", "-c", "exit 0"]];
    const digest = work.profileDigest("web", 1, "web", checks, 60);
    const verdict = '{"criteria":[{"id":"c1","outcome":"met"}]}';
    const script = `printf '%s' '${PROOF}' > "$(dirname "$HMU_RUN_VERDICT")/already-done"; printf '%s' '${verdict}' > "$HMU_RUN_VERDICT"`;
    const j = reviewJob(
      { url, base, head, digest, checks },
      ["sh", "-c", script],
      undefined,
      [],
      join(d, "state"),
    );
    await expect(reviewRun(j)).rejects.toThrow("the already-done marker is only for a build Run");
    // The same agent without the marker still gets its verdict through.
    const ok = reviewJob(
      { url, base, head, digest, checks },
      ["sh", "-c", `printf '%s' '${verdict}' > "$HMU_RUN_VERDICT"`],
      undefined,
      [],
      join(d, "state-ok"),
    );
    expect((await reviewRun(ok)).verdict.criteria[0]?.outcome).toBe("met");
  }, 60_000);
});

describe("the build prompt and the console line", () => {
  const h = (purpose: string) => ({
    run: { purpose },
    ticket: { name: "web#1", title: "T", fix_round: 0 },
    request: { code: "web", title: "S", text: "s" },
  });

  test("names the marker and the evidence for a build Run only", () => {
    const b = handoffPrompt("a/b", h("build"), "/run/report.md");
    expect(b).toContain("/run/already-done");
    expect(b).toContain("already on the head of main");
    expect(b).toContain("evidence");
    expect(handoffPrompt("a/b", h("fix"), "/run/report.md")).not.toContain("already-done");
  });

  test("the console line says the end was already done", () => {
    const line = endedLine(
      "R1",
      "web#1",
      { already_done: { head_sha: "a", evidence: "e" } },
      undefined,
      "Ticket",
      "Review",
    );
    expect(line).toBe(
      "run R1 of web#1: ended already done: nothing changed, the evidence goes to review; the Ticket is in Review",
    );
  });
});
