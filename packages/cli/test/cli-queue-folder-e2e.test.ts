/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` lands a folder-backed project (no Rust counterpart): the bare
// repository stands for GitHub, the project's working folder is a clone of it.
// Direct push moves only the base on the remote, with a lease; a base that moved
// meanwhile is rebuilt on, or its conflict returns the Ticket; the folder's base
// branch follows the landing when the folder is clean and is never touched when
// it is not.

import { expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git, pass, results, shop } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;

/** Whether git has `merge-tree --write-tree` (2.38 and later), which the Queue's merge uses. */
const writeTree = (() => {
  const m = /(\d+)\.(\d+)/.exec(Bun.spawnSync(["git", "--version"]).stdout.toString());
  return m !== null && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
})();

const g = (h: Harness, dir: string, ...args: string[]) => git(h.dir, ["--git-dir", dir, ...args]);

interface Setup {
  origin: string;
  folder: string;
  head: string;
}

/** The folder is a clone of the stand-in for GitHub; `dirty` leaves work in it not committed. */
function cloneFolder(h: Harness, origin: string, dirty: boolean): string {
  const folder = join(h.dir, "workspace", "web");
  mkdirSync(join(h.dir, "workspace"), { recursive: true });
  git(h.dir, ["clone", "--quiet", "--", origin, folder]);
  if (dirty) {
    writeFileSync(join(folder, "README.md"), "# edited, not committed\n");
    writeFileSync(join(folder, "notes.txt"), "untracked\n");
    writeFileSync(join(folder, "staged.txt"), "staged\n");
    git(folder, ["add", "staged.txt"]);
  }
  return folder;
}

/** Name `folder` as the working folder in a role's policy file. */
function bindFolder(h: Harness, role: "runner" | "queue", agentName: string, folder: string): void {
  const file = join(h.configDir(), role, "shop", `${agentName}.json`);
  const cfg = JSON.parse(readFileSync(file, "utf8")) as Json;
  if (role === "queue") cfg.folder = folder;
  else ((cfg.repos as Record<string, Json>).web as Json).folder = folder;
  writeFileSync(file, JSON.stringify(cfg));
}

/** Ticket site#1 built in the folder, accepted, and the Queue enrolled on the folder. */
async function accepted(h: Harness, dirty = false): Promise<Setup> {
  const origin = await shop(h, agent(h.dir, "writer", "echo first > first.txt"), []);
  const folder = cloneFolder(h, origin, dirty);
  bindFolder(h, "runner", "builder", folder);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const v = await info(h, "site#1");
  await ok(h, ["-p", "shop", "ticket", "accept", "site#1", "--if-rev", String(v.rev)]);
  await ok(h, ["-p", "shop", "agent", "new", "lander"]);
  await ok(h, ["agent", "enroll", "shop/lander"]);
  await ok(h, ["-p", "shop", "group", "add", "dev", "lander"]);
  const k = JSON.parse(
    readFileSync(join(h.configDir(), "agents/shop", "lander.json"), "utf8"),
  ) as Json;
  await ok(h, [
    ...["-p", "shop", "queue", "enroll", "lander", "--repo", "web"],
    ...["--device", String(k.device_id)],
  ]);
  const profile = JSON.parse(
    await ok(h, ["-p", "shop", "--json", "profile", "show", "web"]),
  ) as Json;
  const file = join(h.configDir(), "queue/shop/lander.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      agent_id: k.agent_id,
      repo: "web",
      url: origin,
      base: "main",
      profiles: { web: { rev: profile.rev, sha256: profile.sha256 } },
      git_env: ["HOME", "PATH"],
    }),
  );
  bindFolder(h, "queue", "lander", folder);
  const runs = (await info(h, "site#1")).runs as Json[];
  return { origin, folder, head: String((runs[0] as Json).head_sha) };
}

const queue = async (h: Harness) => {
  const status = await h.run(["--as", "shop/lander", "queue", "--once"], {
    ...h.vars,
    HMU_WORKER_ANY_OS: "1",
  });
  return [status, h.out.take()] as const;
};

/** What a landing must leave as it is in a folder with work in it: files, index, branches. */
function untouched(folder: string): Record<string, string> {
  const read = (p: string) => readFileSync(join(folder, p)).toString("base64");
  return {
    head: git(folder, ["rev-parse", "HEAD"]),
    branch: git(folder, ["symbolic-ref", "HEAD"]),
    main: git(folder, ["rev-parse", "refs/heads/main"]),
    status: git(folder, ["status", "--porcelain=v1"]),
    index: readFileSync(join(folder, ".git", "index")).toString("base64"),
    readme: read("README.md"),
    notes: read("notes.txt"),
    staged: read("staged.txt"),
    files: readdirSync(folder).sort().join(","),
  };
}

/** The folder's `origin` runs `script` in place of git's own program for `kind` (a fetch or a push). */
function wrap(folder: string, kind: "uploadpack" | "receivepack", script: string): void {
  chmodSync(script, 0o755);
  git(folder, ["config", `remote.origin.${kind}`, script]);
}

test("Direct push lands on the base, only the base is pushed, and a clean folder follows", async () => {
  const h = await Harness.start();
  const { origin, folder, head } = await accepted(h);
  // Every ref the remote is told to update: its own pre-receive hook records them, whatever address was pushed to.
  const trace = join(h.dir, "push-trace.log");
  const hook = join(origin, "hooks", "pre-receive");
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ncat >> '${trace}'\n`);
  chmodSync(hook, 0o755);
  const [status, said] = await queue(h);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  // c1: the landing commit is on the base of the stand-in for GitHub, and the Ticket is Done.
  expect((await info(h, "site#1")).state).toBe("done");
  const landed = g(h, origin, "rev-parse", "main");
  expect(landed).not.toBe(g(h, origin, "rev-parse", `${head}^`));
  expect(g(h, origin, "ls-tree", "--name-only", landed)).toContain("first.txt");
  // c2: the remote saw an update of main and of no other ref; no `hmu/...` ref is there now either.
  const sent = readFileSync(trace, "utf8");
  expect(sent).toContain("refs/heads/main");
  expect(sent).not.toMatch(/refs\/heads\/(?!main)/);
  expect(sent).not.toContain("hmu/");
  expect(results(origin)).toEqual([]);
  expect(g(h, origin, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
  // c4: the folder's base branch is the landed commit, the work tree too.
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(landed);
  expect(git(folder, ["status", "--porcelain=v1"])).toBe("");
  expect(existsSync(join(folder, "first.txt"))).toBe(true);
  // The staging ref stayed in the folder and is gone after the landing.
  expect(git(folder, ["for-each-ref", "refs/heads/hmu/queue"])).toBe("");
});

test("a push address configured on origin is not used: the base lands where it was fetched from", async () => {
  const h = await Harness.start();
  const { origin, folder } = await accepted(h);
  // A fork at the same base commit, set as origin's push address.
  const fork = join(h.dir, "fork.git");
  git(h.dir, ["clone", "--quiet", "--bare", "--", origin, fork]);
  git(folder, ["config", "remote.origin.pushurl", fork]);
  const forkBefore = g(h, fork, "rev-parse", "main");
  const [status, said] = await queue(h);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect((await info(h, "site#1")).state).toBe("done");
  const landed = g(h, origin, "rev-parse", "main");
  expect(landed).not.toBe(forkBefore);
  expect(g(h, fork, "rev-parse", "main")).toBe(forkBefore);
  expect(g(h, fork, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
});

test("a folder on another branch has its base branch moved and nothing else", async () => {
  const h = await Harness.start();
  const { origin, folder } = await accepted(h);
  git(folder, ["checkout", "--quiet", "-b", "side"]);
  const before = git(folder, ["rev-parse", "HEAD"]);
  expect((await queue(h))[0]).toBe(EXIT_OK);
  expect((await info(h, "site#1")).state).toBe("done");
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(g(h, origin, "rev-parse", "main"));
  expect(git(folder, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
  expect(git(folder, ["rev-parse", "HEAD"])).toBe(before);
  expect(existsSync(join(folder, "first.txt"))).toBe(false);
});

test("a folder with uncommitted changes is left exactly as it is and the Ticket says so", async () => {
  const h = await Harness.start();
  const { origin, folder } = await accepted(h, true);
  const before = untouched(folder);
  const [status, said] = await queue(h);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  const t = await info(h, "site#1");
  expect(t.state).toBe("done");
  // The base of the remote moved, the folder did not: files, index and branch as they were.
  expect(g(h, origin, "rev-parse", "main")).not.toBe(before.main);
  expect(untouched(folder)).toEqual(before);
  const note = String((t.github as Json | null)?.folder_note);
  expect(note).toContain("uncommitted changes");
  expect(note).toContain("main");
});

/** The folder's fetches run `upload-pack` through a script; after the second since `count` was set, it runs `after`. */
function moveAfterSecondFetch(h: Harness, folder: string, after: string): string {
  const count = join(h.dir, "fetch-count");
  const script = join(h.dir, "fetch-wrap.sh");
  writeFileSync(
    script,
    `#!/bin/sh
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX
[ -f '${count}' ] || exec git upload-pack "$@"
n=$(( $(cat '${count}') + 1 ))
echo $n > '${count}'
git upload-pack "$@"
rc=$?
[ "$n" = 2 ] && ${after}
exit $rc
`,
  );
  wrap(folder, "uploadpack", script);
  return count;
}

test("a base that moved between the fetch and the push is rebuilt on and lands", async () => {
  const h = await Harness.start();
  const { origin, folder } = await accepted(h);
  // A lead's commit on another file waits in its own clone; the push of it comes just after the Queue's second fetch.
  const lead = join(h.dir, "lead");
  git(h.dir, ["clone", "--quiet", "--", origin, lead]);
  writeFileSync(join(lead, "lead.txt"), "lead\n");
  git(lead, ["add", "--all"]);
  git(lead, ["commit", "--quiet", "-m", "Lead"]);
  const moved = git(lead, ["rev-parse", "HEAD"]);
  const count = moveAfterSecondFetch(
    h,
    folder,
    `git -C '${lead}' push --quiet '${origin}' HEAD:main`,
  );
  writeFileSync(count, "0");
  // The push is refused on its lease; the base is read back as moved, so the entry waits to be rebuilt.
  const [first] = await queue(h);
  expect(first).toBe(EXIT_OK);
  expect(g(h, origin, "rev-parse", "main")).toBe(moved);
  expect((await info(h, "site#1")).state).toBe("queue");
  // The next pass checks the candidate on the new base again and lands it.
  const [second, said] = await queue(h);
  expect(second).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect((await info(h, "site#1")).state).toBe("done");
  const landed = g(h, origin, "rev-parse", "main");
  expect(g(h, origin, "merge-base", "--is-ancestor", moved, landed)).toBe("");
  const tree = g(h, origin, "ls-tree", "--name-only", landed);
  expect(tree).toContain("lead.txt");
  expect(tree).toContain("first.txt");
  expect(git(folder, ["rev-parse", "refs/heads/main"])).toBe(landed);
});

test.skipIf(!writeTree)(
  "a base that moved in a way that conflicts returns the Ticket with the reason",
  async () => {
    const h = await Harness.start();
    const { origin, folder } = await accepted(h);
    const lead = join(h.dir, "lead");
    git(h.dir, ["clone", "--quiet", "--", origin, lead]);
    writeFileSync(join(lead, "first.txt"), "lead\n");
    git(lead, ["add", "--all"]);
    git(lead, ["commit", "--quiet", "-m", "Lead"]);
    const moved = git(lead, ["rev-parse", "HEAD"]);
    const count = moveAfterSecondFetch(
      h,
      folder,
      `git -C '${lead}' push --quiet '${origin}' HEAD:main`,
    );
    writeFileSync(count, "0");
    expect((await queue(h))[0]).toBe(EXIT_OK);
    const [status, said] = await queue(h);
    expect(status).toBe(EXIT_OK);
    expect(said).toContain("site#1: ready");
    const back = await info(h, "site#1");
    expect([back.state, back.fix_round]).toEqual(["ready", 1]);
    expect(String(back.note)).toContain("The base moved and the candidate conflicts with it.");
    // The base stays where the lead put it; the folder's branch did not move either.
    expect(g(h, origin, "rev-parse", "main")).toBe(moved);
    expect(git(folder, ["rev-parse", "refs/heads/main"])).not.toBe(moved);
  },
);
