/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a Runner does with git (crates/hmu/src/runner_git.rs and
// runner_git_mirror.rs). This is the trusted side: nothing a Run wrote is
// ever git's configuration here.
// - The mirror is a bare repository in the Runner's own state.
// - The agent's folder is a checkout of one commit sharing no metadata the
//   Runner reads back.
// - What the agent left is taken as files with the mirror as the
//   repository and the Runner's own index; the base is merged without a
//   work tree.
// - Every command runs with the Runner's configuration only: no global or
//   system file, no hooks, no file monitor; an address, a branch or a ref
//   is one argument after the options; git never asks a person.
// - The result goes to the one ref of its Run, only if that ref is not there.

import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { NEEDED } from "@hitmeup/proto";
import { Done, type Exec, exec } from "./runner-exec.ts";
import { randomHex } from "./runner-state.ts";
import { laneBase, laneRoot } from "./worker-lanes.ts";
import { current } from "./worker-scope.ts";

/** How long one git command may take (ms). */
const GIT_TIMEOUT_MS = 600_000;

/** Options every git command here runs with. */
const FIXED = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "gc.auto=0",
  "-c",
  "commit.gpgSign=false",
  "-c",
  "init.defaultBranch=work",
];

export interface GitIdentity {
  name: string;
  email: string;
}

export interface PushError {
  why: string;
  refused: boolean;
}

/** A work tree for one command: the folder, and the Runner's index for it. */
export interface Tree {
  dir: string;
  index: string;
}

/** One git command at a time on one mirror, in this process. */
const chains = new Map<string, Promise<unknown>>();
async function oneAtATime<T>(mirror: string, f: () => Promise<T>): Promise<T> {
  const before = chains.get(mirror) ?? Promise.resolve();
  const mine = before.then(f, f);
  const tail = mine.catch(() => {});
  chains.set(mirror, tail);
  try {
    return await mine;
  } finally {
    if (chains.get(mirror) === tail) chains.delete(mirror);
  }
}

const cwdOf = (mirror: string) => dirname(mirror);

export class Git {
  constructor(
    /** Variables passed through by name (the policy's list). */
    readonly pass: string[],
    /** Empty for operations that do not create commits. */
    readonly identity?: GitIdentity,
  ) {}

  async run(
    cwd: string,
    repo: [string, Tree?] | undefined,
    list: string[],
    stdoutFd?: number,
  ): Promise<Done> {
    // Found on this process's PATH, as Rust's Command finds it; the child's environment is cleared.
    const argv = [Bun.which("git") ?? "git", ...FIXED];
    if (current() !== undefined) argv.push("-c", "http.followRedirects=false");
    const set: [string, string][] = [
      ["LC_ALL", "C"],
      ["GIT_TERMINAL_PROMPT", "0"],
      ["GIT_CONFIG_GLOBAL", "/dev/null"],
      ["GIT_CONFIG_NOSYSTEM", "1"],
      ["GIT_ATTR_NOSYSTEM", "1"],
      ["GIT_NO_REPLACE_OBJECTS", "1"],
    ];
    if (this.identity !== undefined) {
      const { name, email } = this.identity;
      set.push(
        ["GIT_AUTHOR_NAME", name],
        ["GIT_COMMITTER_NAME", name],
        ["GIT_AUTHOR_EMAIL", email],
        ["GIT_COMMITTER_EMAIL", email],
      );
    } else if (list[0] === "commit" || list[0] === "commit-tree") {
      return new Done(undefined, "", "", NEEDED, 0);
    }
    if (repo !== undefined) {
      const [mirror, tree] = repo;
      argv.push(`--git-dir=${mirror}`);
      if (tree !== undefined) {
        argv.push(`--work-tree=${tree.dir}`);
        set.push(["GIT_INDEX_FILE", tree.index]);
      }
    }
    argv.push(...list);
    const x: Exec = {
      argv,
      cwd,
      pass: this.pass,
      set,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutput: 256 * 1024,
    };
    if (stdoutFd !== undefined) x.stdoutFd = stdoutFd;
    // Several Runs of a role share its mirror: one git command at a time.
    return repo === undefined ? exec(x) : oneAtATime(repo[0], () => exec(x));
  }

  static said(done: Done, list: string[]): string {
    if (done.ok()) return done.out.trim();
    throw new Error(done.why(`git ${list[0] ?? ""}`));
  }

  /** git on the mirror; its standard output, or it throws why it failed. */
  async ok(mirror: string, list: string[]): Promise<string> {
    return Git.said(await this.run(cwdOf(mirror), [mirror], list), list);
  }

  /** git on the mirror with `tree` as its work tree. */
  async at(mirror: string, tree: Tree, list: string[]): Promise<string> {
    return Git.said(await this.run(tree.dir, [mirror, tree], list), list);
  }

  /** Make `tree.dir` (new) a checkout of `sha`: a worktree of the clone for a commit, a plain copy of a tree. */
  async export(mirror: string, tree: Tree, sha: string): Promise<void> {
    mkdirSync(dirname(tree.index), { recursive: true });
    rmSync(tree.index, { force: true });
    if (await this.isCommit(mirror, sha)) {
      mkdirSync(dirname(tree.dir), { recursive: true });
      await this.ok(mirror, [
        "worktree",
        "add",
        "--detach",
        "--force",
        "--quiet",
        "--end-of-options",
        tree.dir,
        sha,
      ]);
      await this.at(mirror, tree, ["read-tree", "--end-of-options", sha]);
      return;
    }
    await this.copy(mirror, tree, sha);
  }

  /** Make `tree.dir` (new) a plain copy of the files of `sha`, with no repository in it. */
  async copy(mirror: string, tree: Tree, sha: string): Promise<void> {
    mkdirSync(dirname(tree.index), { recursive: true });
    rmSync(tree.index, { force: true });
    mkdirSync(tree.dir, { recursive: true });
    await this.at(mirror, tree, ["read-tree", "--end-of-options", sha]);
    await this.at(mirror, tree, ["checkout-index", "--all", "--force"]);
  }

  /** Give the agent a repository of its own in `dir`, with one commit of what is there. */
  async scratch(dir: string): Promise<void> {
    // A worktree is a repository already: its HEAD is where it starts.
    if (existsSync(join(dir, ".git"))) return;
    for (const list of [
      ["init", "--quiet"],
      ["add", "--all"],
      ["commit", "--quiet", "--allow-empty", "-m", "where this Run starts"],
    ]) {
      Git.said(await this.run(dir, undefined, list), list);
    }
  }

  /** Take the files of `tree.dir` as a commit on top of `parent`; undefined when nothing differs. */
  async snapshot(
    mirror: string,
    tree: Tree,
    parent: string,
    message: string,
  ): Promise<string | undefined> {
    await this.at(mirror, tree, ["read-tree", "--end-of-options", parent]);
    await this.at(mirror, tree, ["add", "--all"]);
    const files = await this.at(mirror, tree, ["write-tree"]);
    const before = await this.ok(mirror, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${parent}^{tree}`,
    ]);
    if (files === before) return undefined;
    return this.ok(mirror, ["commit-tree", files, "-p", parent, "-m", message]);
  }

  /** The merge tree of `a` and `b` in the mirror; undefined when they do not merge cleanly. */
  async mergeTree(
    mirror: string,
    a: string,
    b: string,
    scratch: string,
  ): Promise<string | undefined> {
    const args = ["merge-tree", "--write-tree", a, b];
    const done = await this.run(cwdOf(mirror), [mirror], args);
    const legacy =
      done.err.includes("unknown rev --write-tree") ||
      (done.err.includes("unknown option") && done.err.includes("write-tree"));
    if (legacy) {
      const { mergeByPath } = await import("./runner-git-merge.ts");
      return mergeByPath(this, mirror, b, a, scratch);
    }
    if (done.exit === 1 && done.stopped === undefined) return undefined;
    const first = Git.said(done, args).split("\n")[0];
    if (first === undefined || first === "") throw new Error("Git did not name the merge tree");
    return first;
  }

  /** `head` with commit `base` merged in: `head` itself when it has it, a merge commit, or undefined. */
  async merged(
    mirror: string,
    [base, head]: [string, string],
    scratch: string,
  ): Promise<string | undefined> {
    if ((await this.run(cwdOf(mirror), [mirror], ["merge-base", "--is-ancestor", base, head])).ok())
      return head;
    const files = await this.mergeTree(mirror, head, base, scratch);
    if (files === undefined) return undefined;
    return this.ok(mirror, [
      "commit-tree",
      files,
      "-p",
      head,
      "-p",
      base,
      "-m",
      "Merge the base branch",
    ]);
  }

  /** Hold commit `sha` in the mirror for Run `id` until it is dropped. */
  async keep(mirror: string, id: string, sha: string): Promise<void> {
    await this.ok(mirror, ["update-ref", "--", `refs/hmu/run/${id.toLowerCase()}`, sha]);
  }

  /** Let go of what the mirror held for Run `id`. */
  async drop(mirror: string, id: string): Promise<void> {
    await this.ok(mirror, ["update-ref", "-d", "--", `refs/hmu/run/${id.toLowerCase()}`]).catch(
      () => {},
    );
  }

  /** Push with `lease`: a refusal by the remote is told apart from a failure. */
  async pushWithLease(
    mirror: string,
    url: string,
    lease: string,
    spec: string,
  ): Promise<PushError | undefined> {
    const done = await this.run(
      cwdOf(mirror),
      [mirror],
      ["push", "--porcelain", lease, "--", url, spec],
    );
    if (done.ok()) return undefined;
    const refused = done.out
      .split("\n")
      .some(
        (l) =>
          l.startsWith("!\t") && (l.includes("\t[remote rejected]") || l.includes("\t[rejected]")),
      );
    return { why: done.why("git push"), refused };
  }

  /** Push commit `sha` to `ref` at `url`, only if that ref is not there: an existing ref never moves. */
  push(mirror: string, url: string, sha: string, ref: string): Promise<PushError | undefined> {
    return this.pushWithLease(mirror, url, `--force-with-lease=${ref}:`, `${sha}:${ref}`);
  }

  /** The commit `ref` is at on `url`; undefined: it is not there. */
  async remote(mirror: string, url: string, ref: string): Promise<string | undefined> {
    const out = await this.ok(mirror, ["ls-remote", "--", url, ref]);
    for (const l of out.split("\n")) {
      const [sha, actual] = l.split("\t");
      if (actual === ref && sha !== undefined) return sha;
    }
    return undefined;
  }

  /** Whether `ancestor` is in the history of `head`. */
  async contains(mirror: string, ancestor: string, head: string): Promise<boolean> {
    const done = await this.run(
      cwdOf(mirror),
      [mirror],
      ["merge-base", "--is-ancestor", ancestor, head],
    );
    if (done.stopped === undefined && done.exit === 0) return true;
    if (done.stopped === undefined && done.exit === 1) return false;
    throw new Error(done.why("git merge-base"));
  }

  /** The mirror at `mirror` (made when it is not there), with `base` fetched from `url`: its commit now. */
  async base(mirror: string, url: string, base: string): Promise<string> {
    await this.ensureMirror(mirror);
    // Each fetch has a ref of its own: a Run beside it cannot move it first.
    const own = `refs/hmu/fetch/${randomHex(8)}`;
    await this.ok(mirror, [
      "fetch",
      "--no-tags",
      "--quiet",
      "--",
      url,
      `+refs/heads/${base}:${own}`,
    ]);
    try {
      return await this.commit(mirror, own);
    } finally {
      await this.ok(mirror, ["update-ref", "-d", "--", own]).catch(() => {});
    }
  }

  /** Whether `sha` names a commit in the mirror (not a tree). */
  async isCommit(mirror: string, sha: string): Promise<boolean> {
    return (
      (await this.ok(mirror, ["cat-file", "-t", "--end-of-options", sha]).catch(() => "")) ===
      "commit"
    );
  }

  /** The commit `name` is in the mirror. */
  commit(mirror: string, name: string): Promise<string> {
    return this.ok(mirror, ["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`]);
  }

  async ensureMirror(mirror: string): Promise<void> {
    await oneAtATime(mirror, async () => {
      if (existsSync(join(mirror, "HEAD"))) return;
      const parent = dirname(mirror);
      mkdirSync(parent, { recursive: true });
      const made = ["init", "--bare", "--quiet", "--", mirror];
      Git.said(await this.run(parent, undefined, made), made);
    });
  }

  /** Fetch `ref` from `url` into the mirror; it must be at `sha` (the result a fix starts from). */
  async fetchCommit(mirror: string, url: string, ref: string, sha: string): Promise<void> {
    const local = `refs/hmu/prev/${sha}`;
    await this.ok(mirror, ["fetch", "--no-tags", "--quiet", "--", url, `+${ref}:${local}`]);
    const at = await this.commit(mirror, local);
    if (at !== sha) throw new Error(`${ref} is at ${at}, not at ${sha}`);
  }

  /** Remove the clone's worktrees under `dir` (a Run's folder), then what is left of gone ones. */
  async unlink(clone: string, dir: string): Promise<void> {
    if (!isFile(join(clone, "HEAD"))) return;
    const listed = await this.ok(clone, ["worktree", "list", "--porcelain"]).catch(() => "");
    let under = dir;
    try {
      under = realpathSync(dir);
    } catch {
      // Not there.
    }
    const inside = (p: string, d: string) => p === d || p.startsWith(`${d}/`);
    for (const l of listed.split("\n")) {
      if (!l.startsWith("worktree ")) continue;
      const p = l.slice("worktree ".length);
      if (inside(p, under) || inside(p, dir)) {
        await this.ok(clone, [
          "worktree",
          "remove",
          "--force",
          "--force",
          "--end-of-options",
          p,
        ]).catch(() => {});
      }
    }
    await this.ok(clone, ["worktree", "prune"]).catch(() => {});
  }

  /** Clear what a clone gathers: stale fetch refs, gone worktrees, unreferenced objects older than `days`. */
  async tidy(clone: string, days: number): Promise<void> {
    if (!isFile(join(clone, "HEAD"))) return;
    const left = await this.ok(clone, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/hmu/fetch/",
    ]).catch(() => "");
    for (const name of left.split("\n").filter((l) => l.startsWith("refs/hmu/fetch/"))) {
      await this.ok(clone, ["update-ref", "-d", "--", name]).catch(() => {});
    }
    await this.ok(clone, ["worktree", "prune", `--expire=${days}.days.ago`]).catch(() => {});
    await this.ok(clone, ["gc", "--quiet", `--prune=${days}.days.ago`]).catch(() => {});
  }

  /** Bring commit `sha` of a Run kept before the `worktrees` folder from its old mirror. */
  async adopt(clone: string, old: string, sha: string): Promise<void> {
    if (clone === old || (await this.isCommit(clone, sha)) || !isFile(join(old, "HEAD"))) return;
    await this.ok(clone, [
      "fetch",
      "--no-tags",
      "--quiet",
      "--",
      old,
      "+refs/hmu/run/*:refs/hmu/run/*",
    ]).catch(() => {});
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The mirror a Runner kept under its own state before the `worktrees` folder was set. */
export const oldMirror = (state: string, name: string) =>
  join(laneBase(state), "repos", `${name}.git`);

/** Where the clone of repository `name` is: under the owner's `worktrees` folder, else the role's state. */
export function mirror(state: string, name: string): string {
  const root = laneRoot();
  return root !== undefined ? join(root, name, "clone") : oldMirror(state, name);
}
