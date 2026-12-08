/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a Runner does with git (crates/hmu/src/runner_git.rs). This is the
// trusted side: nothing a Run wrote is ever git's configuration here.
// - The store is the project's own repository (runner-store.ts), never a
//   copy kept in the Runner's state. Here it is `mirror`, a git directory.
//   The Runner never moves a branch checked out in it, and never touches its
//   index, work tree, configuration or hooks.
// - The agent's folder is a checkout of one commit and a repository of its
//   own (runner-git-tree.ts), sharing no metadata the Runner reads back.
// - What the agent left is taken as files with the store as the repository
//   and the Runner's own index; the base is merged without a work tree.
// - Every command runs with the Runner's configuration only: no global or
//   system file, no hooks, no file monitor; an address, a branch or a ref
//   is one argument after the options; git never asks a person.
// - The result goes to the one ref of its Run, in the store, only if that
//   ref is not there. It is never pushed to the project's remote.

import { dirname } from "node:path";
import { NEEDED } from "@hitmeup/proto";
import { Done, type Exec, exec } from "./runner-exec.ts";
import { copyTree, exportTree, scratchRepo, snapshotTree } from "./runner-git-tree.ts";
import { randomHex } from "./runner-state.ts";
import { isStore } from "./runner-store.ts";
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

  /** git in `dir` with no repository named (one made there, or found there); it throws why it failed. */
  async plain(dir: string, list: string[]): Promise<string> {
    return Git.said(await this.run(dir, undefined, list), list);
  }

  /** Make `tree.dir` (new) a checkout of `sha`: a repository of its own for a commit, a plain copy of a tree. */
  export(mirror: string, tree: Tree, sha: string): Promise<void> {
    return exportTree(this, mirror, tree, sha);
  }

  /** Make `tree.dir` (new) a plain copy of the files of `sha`, with no repository in it. */
  copy(mirror: string, tree: Tree, sha: string): Promise<void> {
    return copyTree(this, mirror, tree, sha);
  }

  /** Give the agent a repository of its own in `dir`, with one commit of what is there. */
  scratch(dir: string): Promise<void> {
    return scratchRepo(this, dir);
  }

  /** Take the files of `tree.dir` as a commit on top of `parent`; undefined when nothing differs. */
  snapshot(
    mirror: string,
    tree: Tree,
    parent: string,
    message: string,
  ): Promise<string | undefined> {
    return snapshotTree(this, mirror, tree, parent, message);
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

  /**
   * Put commit `sha` on `ref` at `url`, only if that ref is not there: an existing ref never moves.
   * Where `url` is the store itself (a candidate's or a landing's ref), the ref is made in it directly.
   */
  async push(
    mirror: string,
    url: string,
    sha: string,
    ref: string,
  ): Promise<PushError | undefined> {
    if (!isStore(mirror, url))
      return this.pushWithLease(mirror, url, `--force-with-lease=${ref}:`, `${sha}:${ref}`);
    const done = await this.run(
      cwdOf(mirror),
      [mirror],
      ["update-ref", "--no-deref", "--", ref, sha, ""],
    );
    // A ref in the store that cannot be made is the store's refusal, not a lost connection.
    return done.ok() ? undefined : { why: done.why("git update-ref"), refused: true };
  }

  /** Delete `ref` at `url` while it is at `sha`; where `url` is the store itself, in it directly. */
  async deleteRef(mirror: string, url: string, ref: string, sha: string): Promise<void> {
    if (!isStore(mirror, url)) {
      const e = await this.pushWithLease(
        mirror,
        url,
        `--force-with-lease=${ref}:${sha}`,
        `:${ref}`,
      );
      if (e !== undefined) throw new Error(e.why);
      return;
    }
    await this.ok(mirror, ["update-ref", "-d", "--no-deref", "--", ref, sha]);
  }

  /** The commit `ref` is at on `url`; undefined: it is not there. */
  async remote(mirror: string, url: string, ref: string): Promise<string | undefined> {
    if (isStore(mirror, url)) {
      const done = await this.run(
        cwdOf(mirror),
        [mirror],
        ["rev-parse", "--verify", "--quiet", "--end-of-options", ref],
      );
      if (done.ok()) return done.out.trim();
      if (done.stopped === undefined && done.exit === 1) return undefined;
      throw new Error(done.why("git rev-parse"));
    }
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

  /** Whether the repository has a remote named `origin`. */
  async hasOrigin(mirror: string): Promise<boolean> {
    const done = await this.run(cwdOf(mirror), [mirror], ["config", "--get", "remote.origin.url"]);
    return done.ok() && done.out.trim() !== "";
  }

  /**
   * The address `origin` is fetched from (url rewrites applied), never its push
   * address: `remote.origin.pushurl` may name another repository. Undefined: no origin.
   */
  async originFetchUrl(mirror: string): Promise<string | undefined> {
    const done = await this.run(cwdOf(mirror), [mirror], ["remote", "get-url", "origin"]);
    const url = done.out.trim();
    return done.ok() && url !== "" ? url : undefined;
  }

  /**
   * The commit of branch `base` now. A store that is the project's own
   * repository (a local path) holds it. Otherwise it is fetched from the
   * folder's `origin` (else from `url`) into the remote-tracking ref
   * `refs/remotes/origin/<base>`: a branch of the folder, checked out or
   * not, never moves, and nothing is written to the remote.
   */
  async base(mirror: string, url: string, base: string): Promise<string> {
    if (isStore(mirror, url)) return this.commit(mirror, `refs/heads/${base}`);
    const remote = (await this.hasOrigin(mirror)) ? "origin" : undefined;
    // Each fetch has a ref of its own: a Run beside it cannot move it first.
    const own = `refs/hmu/fetch/${randomHex(8)}`;
    const wanted = [`+refs/heads/${base}:${own}`];
    if (remote !== undefined) wanted.push(`+refs/heads/${base}:refs/remotes/origin/${base}`);
    await this.ok(mirror, [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--quiet",
      "--",
      remote ?? url,
      ...wanted,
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

  /**
   * Check that `ref` of `url` is at `sha` (the result a fix starts from). Where `url` is the store
   * itself it already holds the ref; any other address is fetched from.
   */
  async fetchCommit(mirror: string, url: string, ref: string, sha: string): Promise<void> {
    const local = isStore(mirror, url) ? ref : `refs/hmu/prev/${sha}`;
    if (local !== ref)
      await this.ok(mirror, [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--quiet",
        "--",
        url,
        `+${ref}:${local}`,
      ]);
    const at = await this.commit(mirror, local);
    if (at !== sha) throw new Error(`${ref} is at ${at}, not at ${sha}`);
  }

  /** Take what a mirror an earlier Runner kept holds of kept Runs (`refs/hmu/run/*`) into the store. */
  async adopt(store: string, old: string): Promise<void> {
    await this.ok(store, [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--quiet",
      "--",
      old,
      "+refs/hmu/run/*:refs/hmu/run/*",
    ]);
  }
}
