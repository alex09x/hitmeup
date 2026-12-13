/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The options of the Runner's git commands (runner-git.ts): the fixed ones,
// and the gh credential helper for https://github.com on the commands that
// talk to a remote. The token is never here: git calls the helper itself, and
// the helper is a program path plus fixed words.

import { resolve } from "node:path";

/** Options every git command here runs with. */
export const FIXED = [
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

/** The git commands that talk to a remote. */
const TRANSPORT = new Set(["push", "fetch", "ls-remote", "clone", "pull"]);

const KEY = "credential.https://github.com.helper";

/** Where gh keeps its login; handed to the transport git only. */
const LOGIN = ["HOME", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"];

/** The absolute path of gh: HMU_GH when set, else gh on PATH; undefined when there is none. */
export function ghPath(env: Record<string, string | undefined> = process.env): string | undefined {
  const named = env.HMU_GH;
  if (named !== undefined && named !== "") {
    // A bare name is looked up on PATH; a relative path is resolved against the
    // current folder, so git can run the helper from any working directory.
    if (!named.includes("/")) return Bun.which(named, { PATH: env.PATH ?? "" }) ?? undefined;
    return resolve(named);
  }
  return Bun.which("gh", { PATH: env.PATH ?? "" }) ?? undefined;
}

/** `path` as one word of the helper's shell command. */
function word(path: string): string {
  return /^[A-Za-z0-9_./:+@%-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

/**
 * The options that give a transport command `command` the gh credential
 * helper (an empty value first, to clear any other); none for another command
 * or when gh cannot be found.
 */
export function credentialArgs(command: string | undefined, gh = ghPath()): string[] {
  if (command === undefined || !TRANSPORT.has(command) || gh === undefined) return [];
  return ["-c", `${KEY}=`, "-c", `${KEY}=!${word(gh)} auth git-credential`];
}

/** The variables a transport git needs so that gh finds its login (this git only, never an agent). */
export function loginVars(
  env: Record<string, string | undefined> = process.env,
): [string, string][] {
  const vars: [string, string][] = [];
  for (const name of LOGIN) {
    const value = env[name];
    if (value !== undefined && value !== "") vars.push([name, value]);
  }
  return vars;
}

/** What one failure for lack of GitHub credentials says, in place of git's own words. */
export const CREDENTIALS_MISSING =
  "GitHub credentials are missing: gh gave git no login for https://github.com. Run `gh auth login` on this machine; the Queue tries again on its next cycle.";

/**
 * Whether git's error output `err` (of a command that talked to a remote) is a
 * failure for lack of credentials at github.com: no username to read, prompts
 * off, an authentication refusal, or gh itself saying it is not logged in.
 */
export function lacksCredentials(err: string, args: string[]): boolean {
  const github = args.some((arg) => {
    try {
      const url = new URL(arg);
      return url.protocol === "https:" && url.hostname === "github.com";
    } catch {
      return false;
    }
  });
  // Git's own prompt identifies the helper's host after a redirect too.
  if (
    /(?:^|\n)fatal: could not read (?:Username|Password) for ['"]https:\/\/github\.com(?::443)?(?:\/[^'"]*)?['"]/i.test(
      err,
    )
  )
    return true;
  if (!github) return false;
  return /(?:^|\n)(?!remote:)[^\n]*(?:gh auth login|could not read (?:Username|Password)|terminal prompts disabled|Authentication failed)/i.test(
    err,
  );
}

/** Check names from a GitHub rejection. An empty list means GitHub only gave a count. */
export function requiredChecksExpected(err: string): string[] | undefined {
  const lines =
    /^remote: +(?:error: +|- +)?(?:Required status check "([^"\r\n]+)" is expected|\d+ of \d+ required status checks are expected)\./gim;
  const matches = [...err.matchAll(lines)];
  if (matches.length === 0) return undefined;
  return matches.flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
}
