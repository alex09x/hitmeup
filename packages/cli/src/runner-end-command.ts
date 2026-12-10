/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end-of-run step: the commands the machine owner set in the worker file
// (`end_of_run` in routing.json) run in order for a Run's folder, with `{path}`
// in every argument replaced by that folder. A failure, a timeout or a program
// that cannot start is logged in one line and never fails the Run.

export type EndOfRun = {
  /** Argv arrays, run one after the other. */
  commands: string[][];
  /** Longest wait for one command, in seconds. */
  timeout_s: number;
};

export type EndCommandOptions = {
  /** What to run; nothing without it. */
  setting?: EndOfRun | undefined;
  /** Where the log lines go. */
  log?: (line: string) => void;
};

/** The argv of `command` for the Run folder `path`. */
export const expandArgs = (command: string[], path: string): string[] =>
  command.map((a) => a.split("{path}").join(path));

type Result = "ok" | "failed" | "timed out" | "could not start";

async function runOne(argv: string[], timeoutMs: number): Promise<Result> {
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  } catch {
    return "could not start";
  }
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    p.kill("SIGKILL");
  }, timeoutMs);
  try {
    const code = await p.exited;
    if (late) return "timed out";
    return code === 0 ? "ok" : "failed";
  } finally {
    clearTimeout(timer);
  }
}

/** Run the configured commands for the Run folder `path`. Never throws. */
export async function runEndCommands(path: string, opts: EndCommandOptions = {}): Promise<void> {
  const setting = opts.setting;
  if (setting === undefined) return;
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  for (const [i, command] of setting.commands.entries()) {
    let result: Result;
    try {
      result = await runOne(expandArgs(command, path), setting.timeout_s * 1000);
    } catch {
      result = "failed";
    }
    if (result === "ok") continue;
    try {
      log(`end-of-run command ${i + 1} ${result} for ${path}`);
    } catch {
      // A log that fails is no fault of the Run.
    }
  }
}
