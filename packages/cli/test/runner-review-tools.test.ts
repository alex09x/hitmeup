/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A review Run gives a tool the same environment and a checkout of the same
// kind as a build Run: a fake tool in PATH sees the same inherited variables,
// finds a git repository at the head, and its error line reaches the Run log.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { build } from "../src/runner-build.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { transport } from "../src/runner-git-author.ts";
import { Job } from "../src/runner-job.ts";
import { reviewRun } from "../src/runner-purpose.ts";
import { useStore } from "../src/runner-store.ts";

const never = new Promise<string>(() => {});
const OWNER = { name: "Test Owner", email: "owner@example.org" };
const d = mkdtempSync(join(tmpdir(), "hmu-review-tools-"));
const bin = join(d, "bin");
const rec = join(d, "rec");
mkdirSync(bin);
mkdirSync(rec);

// The environment the tool inherits: a user's variable, and one of ours that must not pass.
const saved = { ...process.env };
process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
process.env.TOOLREC = rec;
process.env.USER_SETTING = "kept-for-the-tool";
afterAll(() => {
  process.env = saved;
});

// The fake tool: records where it runs, what git says there and the variables it was given.
const tool = join(bin, "faketool");
writeFileSync(
  tool,
  `#!/bin/sh
if [ "$1" = fail ]; then echo "faketool: the build node refused this checkout" >&2; exit 3; fi
k="$1"
env | grep -v '^HMU_' | grep -v -e '^TMPDIR=' -e '^PWD=' -e '^OLDPWD=' -e '^_=' -e '^SHLVL=' | sort > "$TOOLREC/$k.env"
pwd -P > "$TOOLREC/$k.pwd"
git rev-parse --is-inside-work-tree > "$TOOLREC/$k.git" 2>&1
git status --porcelain > "$TOOLREC/$k.status" 2>&1
`,
);
chmodSync(tool, 0o755);

const run = async (cwd: string, list: string[]) => {
  const g = new Git(["PATH", "HOME"], OWNER);
  return Git.said(await g.run(cwd, undefined, list), list).trim();
};

/** A bare store with two commits on main: its path, the first commit and the head. */
async function origin(): Promise<[string, string, string]> {
  const seed = join(d, "seed");
  mkdirSync(seed);
  await run(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await run(seed, ["add", "--all"]);
  await run(seed, ["commit", "--quiet", "-m", "first"]);
  const base = await run(seed, ["rev-parse", "HEAD"]);
  writeFileSync(join(seed, "page.txt"), "the page\n");
  await run(seed, ["add", "--all"]);
  await run(seed, ["commit", "--quiet", "-m", "second"]);
  const head = await run(seed, ["rev-parse", "HEAD"]);
  await run(d, ["clone", "--quiet", "--bare", "--", seed, join(d, "origin.git")]);
  return [join(d, "origin.git"), base, head];
}

const [url, base, head] = await origin();
const checks = [["sh", "-c", "exit 0"]];
const digest = work.profileDigest("web", 1, "web", checks, 60);
const OK = '{"criteria":[{"id":"c1","outcome":"met"}]}';

type Seen = { state?: string; output?: string };

function job(purpose: string, argv: string[], protocol?: string, seen: Seen[] = []): Job {
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: argv,
      repos: { web: { url, base: "main" } },
      profiles: { web: { rev: 1, sha256: digest } },
      git_env: ["PATH", "HOME"],
      ...(protocol !== undefined ? { protocol } : {}),
    }),
    "A",
    true,
  );
  const handoff = {
    run: { id: `R-${purpose}`, purpose, ref: "refs/heads/hmu/web-1/r1", fence: 1 },
    repo: { name: "web", url, base: "main" },
    profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
    author: OWNER,
    ticket: {
      name: "web#1",
      title: "The page",
      text: "x",
      criteria: [{ id: "c1", text: "it opens" }],
      fix_round: 0,
    },
    request: { code: "web", title: "Site", text: "a site" },
    candidate: { id: "C1", base_sha: base, head_sha: head, ref: "refs/heads/main" },
    previous: null,
  };
  return new Job({
    cfg,
    state: join(d, `state-${purpose}-${seen.length}-${Math.random().toString(36).slice(2)}`),
    addr: "shop/agent",
    handoff,
    argv,
    managed: false,
    cancel: never,
    activity: (_s: unknown, e: Seen[]) => {
      seen.push(...e);
    },
  } as ConstructorParameters<typeof Job>[0]);
}

const noted = (name: string) => readFileSync(join(rec, name), "utf8");

describe("the tool in a review Run", () => {
  test("it gets the same inherited variables as in a build Run", async () => {
    await build(job("build", ["sh", "-c", "cat > /dev/null; faketool build"]));
    const end = await reviewRun(
      job("review", [
        "sh",
        "-c",
        `cat > /dev/null; faketool review; printf '%s' '${OK}' > "$HMU_RUN_VERDICT"`,
      ]),
    );
    expect(end.verdict.criteria[0]?.outcome).toBe("met");
    const built = noted("build.env");
    expect(noted("review.env")).toBe(built);
    expect(built).toContain("USER_SETTING=kept-for-the-tool");
    expect(built).toMatch(/^HOME=/m);
    expect(built).toMatch(/^PATH=.*\/bin:/m);
  }, 60_000);

  test("it runs in the review checkout, which is a git repository at the head", async () => {
    const where = noted("review.pwd").trim();
    expect(where).toContain("/review/tree");
    expect(noted("review.git").trim()).toBe("true");
    // The same git state as the builder's checkout: a clean tree.
    expect(noted("review.status")).toBe(noted("build.status"));
    expect(noted("review.status")).toBe("");
  });

  test("the candidate and its head commit are unchanged by the checkout", async () => {
    const m = await useStore(
      transport(["PATH", "HOME"]),
      parseRunnerConfig(
        "p",
        JSON.stringify({ agent_id: "A", command: ["sh"], repos: { web: { url, base: "main" } } }),
        "A",
        true,
      ),
      join(d, "state-x"),
      "web",
    );
    expect(m).toBe(url);
    expect(await run(url, ["rev-parse", "refs/heads/main"])).toBe(head);
    expect(await run(url, ["branch", "--list"])).toBe("* main");
  });
});

// A fake ACP agent: it runs the tool named in FAKE_TOOL_ARG in its folder, reports the
// call as failed with the tool's error text, and writes the verdict.
const ACP = `
const cp = require("node:child_process");
const fs = require("node:fs");
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const update = (u) => send({ method: "session/update", params: { sessionId: "S1", update: u } });
process.stdin.on("data", (b) => {
  buf += b;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") send({ id: m.id, result: { sessionId: "S1", configOptions: [] } });
    if (m.method === "session/prompt") {
      update({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "execute", title: "faketool fail", status: "pending" });
      const r = cp.spawnSync("faketool", ["fail"], { cwd: process.cwd(), encoding: "utf8" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: r.status === 0 ? "completed" : "failed", rawOutput: r.stderr });
      fs.writeFileSync(process.env.HMU_RUN_VERDICT, ${JSON.stringify(OK)});
      setTimeout(() => send({ id: m.id, result: { stopReason: "end_turn" } }), 20);
    }
  }
});
`;

describe("a failing tool in a review Run", () => {
  test("leaves its error line in the Run's activity log", async () => {
    const script = join(d, "acp-agent.js");
    writeFileSync(script, ACP);
    const seen: Seen[] = [];
    const end = await reviewRun(job("review", [process.execPath, script], "acp", seen));
    expect(end.verdict.criteria[0]?.outcome).toBe("met");
    const failed = seen.filter((e) => e.state === "failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.at(-1)?.output).toContain("faketool: the build node refused this checkout");
  }, 60_000);
});
