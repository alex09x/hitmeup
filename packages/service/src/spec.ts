/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a service job is, and the two pure facts every job starts from: what
// to run and which environment to give it.

import { realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

/** The only environment a job gets: PATH, and HMU_CONFIG_DIR when set. */
export interface ServiceEnvironment {
  PATH: string;
  HMU_CONFIG_DIR?: string;
}

export interface ServiceSpec {
  /** launchd label, e.g. sh.hitmeup.hmud */
  label: string;
  /** Absolute executable first, then its arguments. */
  programArguments: string[];
  environment: ServiceEnvironment;
  /** Absolute path; stdout and stderr both go here. */
  logPath: string;
  /**
   * The program itself writes logPath (a log writer named in programArguments):
   * the manager is given no output directive, so it never opens the file.
   */
  logByProgram?: boolean;
  /** Absolute directory the job starts in; none when absent. */
  workingDirectory?: string;
  /** One line for the systemd unit; the label when absent. */
  description?: string;
}

/**
 * The name/value pairs a renderer writes: only PATH and HMU_CONFIG_DIR, in
 * that order, whatever else the object holds.
 */
export function environmentEntries(env: ServiceEnvironment): [string, string][] {
  const out: [string, string][] = [["PATH", env.PATH]];
  if (env.HMU_CONFIG_DIR !== undefined) out.push(["HMU_CONFIG_DIR", env.HMU_CONFIG_DIR]);
  return out;
}

/** Used when the calling shell has no PATH. */
export const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/** Throws unless every path the job needs is absolute. */
export function assertSpec(spec: ServiceSpec): void {
  const [exe] = spec.programArguments;
  if (exe === undefined || !isAbsolute(exe)) {
    throw new Error(`service executable must be an absolute path: ${exe ?? "(none)"}`);
  }
  if (!isAbsolute(spec.logPath)) {
    throw new Error(`service log path must be an absolute path: ${spec.logPath}`);
  }
  if (spec.workingDirectory !== undefined && !isAbsolute(spec.workingDirectory)) {
    throw new Error(`service working directory must be an absolute path: ${spec.workingDirectory}`);
  }
  if (spec.label === "") throw new Error("service label must not be empty");
}

/**
 * The environment written into a job. It carries the PATH of the calling
 * shell (a conservative default when empty) and, when set, HMU_CONFIG_DIR as
 * an absolute path. Nothing else is copied: no tokens, no session variables.
 */
export function serviceEnvironment(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): ServiceEnvironment {
  const path = env.PATH;
  const out: ServiceEnvironment = { PATH: path === undefined || path === "" ? DEFAULT_PATH : path };
  const dir = env.HMU_CONFIG_DIR;
  if (dir !== undefined && dir !== "") out.HMU_CONFIG_DIR = resolve(cwd, dir);
  return out;
}

export interface RunTargetInput {
  /** process.execPath */
  execPath?: string;
  /** Bun.main: the entry script; a virtual /$bunfs path in a compiled binary. */
  main?: string;
  cwd?: string;
  /** The PATH of the calling shell: where a lasting name of the executable is looked for. */
  path?: string;
}

/**
 * The lasting name of executable `exec`: the first entry of the same name on
 * `path` that leads to the same file, else `exec`. process.execPath is the
 * file behind every link, and a package manager keeps that file in a folder
 * of its version (Homebrew: Cellar/bun/1.4.5/bin/bun behind bin/bun). A job
 * that names the versioned file stops working at the next upgrade.
 */
function lastingName(exec: string, path: string | undefined): string {
  let file: string;
  try {
    file = realpathSync(exec);
  } catch {
    return exec;
  }
  for (const dir of (path ?? "").split(":")) {
    if (!isAbsolute(dir)) continue;
    const named = join(dir, basename(exec));
    try {
      if (named !== exec && realpathSync(named) === file) return named;
    } catch {
      // No such entry in this folder.
    }
  }
  return exec;
}

function isCompiledMain(main: string | undefined): boolean {
  return (
    main === undefined || main === "" || main.startsWith("/$bunfs/") || main.startsWith("B:/~BUN/")
  );
}

/**
 * What the job runs: the compiled binary itself (process.execPath), or bun
 * plus the absolute path of main.ts when run from source. The executable is
 * named as the shell's PATH names it when that leads to the same file. The
 * caller appends the subcommand arguments.
 */
export function resolveRunTarget(input: RunTargetInput = {}): string[] {
  const cwd = input.cwd ?? process.cwd();
  const exec = lastingName(
    resolve(cwd, input.execPath ?? process.execPath),
    input.path ?? process.env.PATH,
  );
  const main = input.main ?? Bun.main;
  if (isCompiledMain(main)) return [exec];
  return [exec, resolve(cwd, main)];
}
