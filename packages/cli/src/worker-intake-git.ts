/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A new project's intake reads its repository (worker-intake.ts): cloned
// shallow into a folder of the intake's own, a URL as it is and a path on
// this machine through file://, so the owner's folder is never written; the
// owner's folder (read only) or the clone gives the Git author and the base
// branch. Every git runs apart from the worker's loop, with a time limit and
// never asking anything.

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gitAuthorError, type IntakeAnswer } from "@hitmeup/proto";
import { killGroup } from "./host-run.ts";

/** How long a clone may take (ms); any other git, a little. */
export const CLONE_MS = 120_000;
const GIT_MS = 15_000;
/** The most of a git's output kept (bytes). */
const OUT_MAX = 64 * 1024;

type Git = { out: string } | { why: string };

/** `text` with no address's sign-in part (`user:secret@`) in it. */
export const scrub = (text: string) => text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi, "$1");

/**
 * `git` with `args`, never asking anything (not git, not ssh), within `limitMs`: its output, or
 * why not. Its whole process group (a transport, a credential helper) ends with it, and it is
 * said to end only once its output has closed.
 */
export function git(args: string[], limitMs = GIT_MS, signal?: AbortSignal): Promise<Git> {
  // Stopped already: not started at all.
  if (signal?.aborted) return Promise.resolve({ why: "the worker stopped" });
  return new Promise((done) => {
    let out = "";
    let err = "";
    let late: string | undefined;
    // No repository the worker's own environment names: only the one `-C` says.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_COMMON_DIR",
      "GIT_CONFIG",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ])
      delete env[k];
    const child = spawn("git", args, {
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "echo",
        GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const timer = setTimeout(() => {
      late = `git took longer than ${Math.round(limitMs / 1000)} s`;
      killGroup(child.pid);
    }, limitMs);
    // The worker stopping ends it too.
    const abort = () => {
      late = "the worker stopped";
      killGroup(child.pid);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    child.on("close", () => signal?.removeEventListener("abort", abort));
    let settled = false;
    const end = (r: Git) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(r);
    };
    child.stdout.on("data", (b: Buffer) => {
      if (out.length < OUT_MAX) out += b.toString("utf8");
    });
    child.stderr.on("data", (b: Buffer) => {
      if (err.length < OUT_MAX) err += b.toString("utf8");
    });
    let failed: string | undefined;
    child.on("error", (e) => {
      failed = e.message;
      // One that never started may never say "close".
      setTimeout(() => end({ why: e.message }), 1000).unref?.();
    });
    // "close": every pipe of its group has closed (or it never started).
    child.on("close", (code) => {
      if (late !== undefined) return end({ why: late });
      if (failed !== undefined) return end({ why: failed });
      if (code === 0) return end({ out: out.trim() });
      end({ why: scrub(err.trim() || `git exited with ${code}`).slice(0, 300) });
    });
  });
}

const value = (r: Git) => ("out" in r && r.out !== "" ? r.out : undefined);

/** Whether `source` names a repository by URL (else a path on this machine). */
export const isUrl = (source: string) =>
  /^(https?|ssh|git|file):\/\//.test(source) || /^[\w.-]+@[\w.-]+:/.test(source);

/** The name the address gives: its path's last part, without `.git` (never a query or a fragment). */
export function nameOfSource(source: string): string {
  let path = source;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
    try {
      path = new URL(source).pathname;
    } catch {
      path = "";
    }
  } else if (/^[\w.-]+@[\w.-]+:/.test(source)) path = source.replace(/^[^:]+:/, "");
  // (The caller keeps it to the shared limit.) A path ending in `.git` itself: the folder above.
  const parts = path.replace(/[/\\]+$/, "").split(/[/\\]/);
  const last = (parts.at(-1) ?? "").replace(/\.git$/, "") || (parts.at(-2) ?? "");
  return last === "" ? "New project" : basename(last);
}

/** `name` and `email` as an author, if both are set and fit the shared rules. */
const pair = (name: string | undefined, email: string | undefined) =>
  name !== undefined && email !== undefined && gitAuthorError({ name, email }) === undefined
    ? { name, email }
    : null;

/** What the repository itself says: its clone, its base branch and Git author. */
export type Read = { clone: string; base: string | null; author: IntakeAnswer["author"] };

/** Where to clone a path from: its work tree's top, or a bare repository itself; or why not. */
async function local(
  source: string,
  git: (args: string[]) => Promise<Git>,
): Promise<{ own: string; from: string } | string> {
  if (!isAbsolute(source)) return "Enter the repository's full path on the machine, or its URL.";
  const path = resolve(source);
  try {
    if (!(await stat(path)).isDirectory()) return `There is no folder ${source} on the machine.`;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? `There is no folder ${source} on the machine.`
      : `The folder ${source} cannot be read on the machine.`;
  }
  if (value(await git(["-C", path, "rev-parse", "--is-bare-repository"])) === "true")
    return { own: path, from: pathToFileURL(path).href };
  const top = value(await git(["-C", path, "rev-parse", "--show-toplevel"]));
  if (top === undefined) return `${source} is not a Git repository.`;
  return { own: top, from: pathToFileURL(top).href };
}

/** `source` cloned into `into`, and what its own folder (a path) or its clone (a URL) says; or why not. */
export async function readRepo(
  source: string,
  into: string,
  signal?: AbortSignal,
): Promise<Read | string> {
  // Every git of it ends when the worker stops (`signal`), not only the clone.
  const g = (args: string[], ms = GIT_MS) => git(args, ms, signal);
  const gone = () => (signal?.aborted ? "The intake ended: the worker stopped." : undefined);
  let from = source;
  let own: string | undefined;
  if (!isUrl(source)) {
    const l = await local(source, g);
    if (typeof l === "string") return gone() ?? l;
    ({ own, from } = l);
  }
  const clone = join(into, "repo");
  const cloned = await g(["clone", "--depth", "1", "--quiet", "--", from, clone], CLONE_MS);
  if ("why" in cloned) return `The repository could not be cloned: ${cloned.why}`;
  // The owner's folder (read only) knows its own config and branches; a URL's clone, this machine's.
  const at = own ?? clone;
  // A whole author: the repository's own pair, else the user's, else the system's; never one of
  // each. (Each scope with what it includes, as git itself reads it.)
  const of = async (scope: string) =>
    pair(
      value(await g(["-C", at, "config", scope, "--includes", "user.name"])),
      value(await g(["-C", at, "config", scope, "--includes", "user.email"])),
    );
  const author =
    (own !== undefined ? await of("--local") : null) ??
    (await of("--global")) ??
    (await of("--system"));
  const head = value(await g(["-C", at, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]));
  const base =
    head?.replace(/^origin\//, "") ?? value(await g(["-C", at, "branch", "--show-current"]));
  // The agent reads the clone: its address (which may say more than the repository) is not kept in
  // it, or the clone is not given at all.
  const removed = await g(["-C", clone, "remote", "remove", "origin"]);
  if ("why" in removed) return `The clone could not be made ready to read: ${removed.why}`;
  const ended = gone();
  if (ended !== undefined) return ended;
  return { clone, base: base !== undefined && base.length <= 100 ? base : null, author };
}
